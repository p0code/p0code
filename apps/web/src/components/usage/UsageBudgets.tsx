import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  UsageDay,
  type EnvironmentId,
  type UsageDetails,
  isProviderInstanceAllowedInActiveProfile,
  resolveActiveAccountProfile,
} from "@t3tools/contracts";
import { formatCount, formatUsd } from "@t3tools/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";
import { useContext, useState } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useProfileThreads, useSteadyThreadShells } from "~/state/entities";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  activeProfileThreadVisibilityAtom,
  isThreadVisibleInActiveProfile,
} from "~/state/projects";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import type { EnvironmentUsageStatus } from "~/state/usage";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  BudgetsSchema,
  PAGE_SIZE,
  budgetUsage,
  combineBudgetPages,
  sameBudget,
  startOfBudgetWeek,
  type UsageBudget,
} from "./usageBudgets.logic";

// One bounded report per machine, shared by all configured targets. Read only while viewing
// budgets and never fan out requests based on an untrusted totalRows value.
const budgetReport = Atom.family((key: string) =>
  Atom.make((get) => {
    const { environmentId, sinceDay, untilDay } = JSON.parse(key) as {
      environmentId: EnvironmentId;
      sinceDay: UsageDay;
      untilDay: UsageDay;
    };
    const pages: UsageDetails[] = [];
    const queries: Array<ReturnType<typeof serverEnvironment.usageDetails>> = [];
    for (let offset = 0; offset < 2000; offset += PAGE_SIZE) {
      const query = serverEnvironment.usageDetails({
        environmentId,
        input: {
          sinceDay,
          untilDay,
          sort: "day",
          descending: true,
          limit: PAGE_SIZE,
          offset,
        },
      });
      queries.push(query);
      const page = get(query);
      if (page.waiting || page._tag === "Initial") return { queries, pending: true, rows: null };
      if (page._tag === "Failure") break;
      pages.push(page.value);
      if (page.value.totalRows > 2000) break;
      if (offset + PAGE_SIZE >= page.value.totalRows) {
        return { queries, pending: false, rows: combineBudgetPages(pages) };
      }
    }
    return { queries, pending: false, rows: null };
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel("usage:budget-report")),
);

const primarySettings = Atom.make((get) => {
  const id = get(primaryEnvironmentIdAtom);
  return id === null ? undefined : get(serverEnvironment.settingsValueAtom(id));
});

export function UsageBudgets({
  environments,
}: {
  environments: readonly EnvironmentUsageStatus[];
}) {
  return (
    <section className="space-y-4">
      <p className="text-sm text-muted-foreground">
        <T>
          Budgets are reminders on this device. They never stop agents. Each machine counts recorded
          chats visible in the current profile. Bot totals cover the bot thread only. Account totals
          follow the provider instance, even after a sign-in change.
        </T>
      </p>
      <p className="text-xs text-muted-foreground">
        <T>
          Days start at midnight UTC and weeks start on Monday. Tokens include cache reads and
          writes. Costs use model list prices. Missing records can lower totals. Refresh to see
          recent activity.
        </T>
      </p>
      {environments.map((environment) => (
        <section key={environment.environmentId} className="min-w-0 rounded-xl border p-4">
          <h2 className="truncate text-sm font-medium">{environment.label}</h2>
          {environment.canReadDiagnostics && environment.isConnected ? (
            <MachineBudgets environmentId={environment.environmentId} />
          ) : (
            <p className="text-sm text-muted-foreground">
              <T>Usage is unavailable on this machine.</T>
            </p>
          )}
        </section>
      ))}
    </section>
  );
}

function MachineBudgets({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const primary = useAtomValue(primarySettings);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const threads = useProfileThreads(useSteadyThreadShells());
  if (!settings || primary === null)
    return (
      <p>
        <T>Waiting for profile settings…</T>
      </p>
    );
  const profiles = primary?.accountProfiles.length ? primary : settings;
  const active = resolveActiveAccountProfile(profiles);
  if (profiles.accountProfiles.length && !active)
    return (
      <p>
        <T>Select a profile to manage budgets.</T>
      </p>
    );
  const targets = new Map([
    ["profile", active ? gt`Profile · ${{ name: active.name }}` : gt`All visible chats`],
  ]);
  for (const thread of threads) {
    if (
      thread.environmentId === environmentId &&
      thread.archivedAt === null &&
      settings.botThreads?.[thread.id]
    ) {
      targets.set("bot:" + thread.id, gt`Bot · ${{ name: thread.title }}`);
    }
  }
  for (const provider of providers) {
    if (
      provider.enabled &&
      isProviderInstanceAllowedInActiveProfile(settings, provider.instanceId) &&
      isProviderInstanceAllowedInActiveProfile(profiles, provider.instanceId)
    ) {
      targets.set(
        "account:" + provider.instanceId,
        gt`Account · ${{ name: provider.displayName || provider.instanceId }}`,
      );
    }
  }
  const storageKey =
    "p0code:usage-budgets:v1:" + JSON.stringify([environmentId, active?.id ?? null]);
  return (
    <BudgetList
      key={storageKey}
      environmentId={environmentId}
      storageKey={storageKey}
      targets={targets}
    />
  );
}

function BudgetList({
  environmentId,
  storageKey,
  targets,
}: {
  environmentId: EnvironmentId;
  storageKey: string;
  targets: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const [saved, setSaved] = useLocalStorage(storageKey, [], BudgetsSchema);
  const [draft, setDraft] = useState<(UsageBudget & { original?: UsageBudget }) | null>(null);
  const budgets = saved.filter((budget) => targets.has(budget.target));
  const editing = draft && targets.has(draft.target) ? draft : null;
  const selectClass = "mt-1 block h-8 w-full rounded-md border bg-background px-2 text-sm";
  return (
    <div className="mt-2 space-y-3 text-sm">
      {budgets.length > 0 && (
        <BudgetMeters
          environmentId={environmentId}
          targets={targets}
          budgets={budgets}
          edit={(budget) => setDraft({ ...budget, original: budget })}
          remove={(budget) => {
            setSaved((current) => current.filter((other) => !sameBudget(budget, other)));
            if (draft && sameBudget(draft.original ?? draft, budget)) setDraft(null);
          }}
        />
      )}
      {editing ? (
        <form
          className="flex flex-wrap items-end gap-2 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            const amount = Number(new FormData(event.currentTarget).get("amount"));
            if (amount <= 0 || !Number.isFinite(amount)) return;
            const { original, ...values } = editing;
            setSaved((current) => [
              ...current.filter(
                (other) =>
                  !sameBudget(editing, other) && (!original || !sameBudget(original, other)),
              ),
              { ...values, amount },
            ]);
            setDraft(null);
          }}
        >
          <label className="min-w-0 max-w-full flex-[2_1_14rem]">
            <T>Budget for</T>
            <select
              className={selectClass}
              value={editing.target}
              onChange={(event) => setDraft({ ...editing, target: event.target.value })}
            >
              {Array.from(targets, ([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <T>Period</T>
            <select
              className={selectClass}
              value={editing.period}
              onChange={(event) =>
                setDraft({ ...editing, period: event.target.value === "day" ? "day" : "week" })
              }
            >
              <option value="day">{gt`Daily`}</option>
              <option value="week">{gt`Weekly`}</option>
            </select>
          </label>
          <label>
            <T>Measure</T>
            <select
              className={selectClass}
              value={editing.unit}
              onChange={(event) =>
                setDraft({
                  ...editing,
                  unit: event.target.value === "tokens" ? "tokens" : "usd",
                  amount: 0,
                })
              }
            >
              <option value="usd">{gt`Estimated USD`}</option>
              <option value="tokens">{gt`Tokens`}</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-[1_1_8rem] flex-col gap-1">
            <T>Limit</T>
            <Input
              required
              type="number"
              min={editing.unit === "tokens" ? 1 : 0.01}
              max={Number.MAX_SAFE_INTEGER}
              step={editing.unit === "tokens" ? 1 : 0.01}
              key={JSON.stringify([editing.original, editing.unit])}
              name="amount"
              defaultValue={editing.amount || ""}
            />
          </label>
          <Button type="submit" size="sm">
            {editing.original || budgets.some((other) => sameBudget(editing, other))
              ? gt`Update budget`
              : gt`Save budget`}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
            <T>Cancel</T>
          </Button>
        </form>
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => setDraft({ target: "profile", unit: "usd", period: "week", amount: 0 })}
        >
          <T>Add budget</T>
        </Button>
      )}
    </div>
  );
}

function BudgetMeters({
  environmentId,
  targets,
  budgets,
  edit,
  remove,
}: {
  environmentId: EnvironmentId;
  targets: ReadonlyMap<string, string>;
  budgets: readonly UsageBudget[];
  edit: (budget: UsageBudget) => void;
  remove: (budget: UsageBudget) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const today = UsageDay.make(useNowMinute().slice(0, 10));
  const sinceDay = budgets.some((b) => b.period === "week") ? startOfBudgetWeek(today) : today;
  const visibility = useAtomValue(activeProfileThreadVisibilityAtom);
  const registry = useContext(RegistryContext);
  const report = useAtomValue(
    budgetReport(JSON.stringify({ environmentId, sinceDay, untilDay: today })),
  );
  const rows = report.rows?.filter((row) =>
    isThreadVisibleInActiveProfile(
      {
        environmentId,
        id: row.threadId,
        projectId: row.projectId,
      },
      visibility,
    ),
  );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
        <span role="status">
          {report.pending
            ? gt`Loading usage details…`
            : !rows
              ? gt`Usage unavailable. The report failed, changed while loading or exceeds 2,000 rows.`
              : gt`Through ${{ date: today }} UTC`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          disabled={report.pending}
          onClick={() => {
            for (const query of report.queries) registry.refresh(query);
          }}
        >
          <T>Refresh usage</T>
        </Button>
      </div>
      {budgets.map((budget) => {
        const usage = rows && budgetUsage(budget, rows, today);
        const format = (value: number) =>
          budget.unit === "usd"
            ? formatUsd(value, locale)
            : gt`${{ count: formatCount(value, locale) }} tokens`;
        return (
          <div
            className="space-y-1 border-t pt-2"
            key={JSON.stringify([budget.target, budget.unit, budget.period])}
          >
            <div className="flex flex-wrap items-center gap-1">
              <span className="min-w-0 flex-1 truncate">{targets.get(budget.target)}</span>
              <Button size="sm" variant="ghost" onClick={() => edit(budget)}>
                <T>Edit</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => remove(budget)}>
                <T>Remove</T>
              </Button>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs tabular-nums">
              <span>
                {budget.period === "week" ? gt`Weekly` : gt`Daily`} ·{" "}
                {usage?.used == null ? "?" : format(usage.used)} / {format(budget.amount)}
              </span>
              {usage?.reached && (
                <strong className="text-destructive">
                  <T>Limit reached</T>
                </strong>
              )}
              {usage?.used === null && !usage.unpriced && (
                <span>
                  <T>No recorded usage</T>
                </span>
              )}
              {usage?.unpriced && (
                <span>
                  <T>Incomplete cost estimate</T>
                </span>
              )}
            </div>
            {usage?.used != null && !usage.unpriced && (
              <div aria-hidden className="h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className={usage.reached ? "h-full bg-destructive" : "h-full bg-primary"}
                  style={{ width: Math.min(100, (usage.used / budget.amount) * 100) + "%" }}
                />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
