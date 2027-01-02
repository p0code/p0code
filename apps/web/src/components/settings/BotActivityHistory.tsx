import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthDiagnosticsReadScope,
  type OrchestrationV2RunStatus,
  type ScopedThreadRef,
  UsageDay,
} from "@t3tools/contracts";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import {
  useQuietThreadProjection,
  useThreadCheckpointSummaries,
  useThreadError,
  useThreadHistory,
} from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { recentBotTurns, touchedBotFiles } from "./BotActivityHistory.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";
import { useProfileBots } from "./useProfileBots";

const USAGE_DAYS = 30;
const FILE_LIMIT = 8;

/** What the active profile's bots did lately. A bot's thread and usage load once it is opened. */
export function BotActivityHistory() {
  const gt = useGT();
  const bots = useProfileBots();
  const { visibleEnvironments: environments } = useSettingsScope();
  if (bots.length === 0) return null;
  const newestFirst = bots.toSorted((left, right) =>
    (right.latestRun?.requestedAt ?? "").localeCompare(left.latestRun?.requestedAt ?? ""),
  );
  return (
    <SettingsSection
      title={gt`Activity`}
      description={gt`Turns and files come from recent thread history. Work by subagents is not included.`}
    >
      {newestFirst.map((bot) => {
        const host = environments.find((env) => env.environmentId === bot.environmentId);
        return (
          <BotActivityRow
            key={scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id))}
            bot={bot}
            host={host?.label}
            connected={host?.connection.phase === "connected"}
          />
        );
      })}
    </SettingsSection>
  );
}

function BotActivityRow({
  bot,
  host,
  connected,
}: {
  readonly bot: EnvironmentThreadShell;
  readonly host: string | undefined;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [open, setOpen] = useState(false);
  const run = bot.latestRun;
  const at = run?.completedAt ?? run?.startedAt ?? run?.requestedAt;
  const approval = bot.hasPendingApprovals || bot.pendingSubagentRequest === "approval";
  const input = bot.hasPendingUserInput || bot.pendingSubagentRequest === "user_input";
  return (
    <div className="px-3 py-3 sm:px-4">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group flex w-full min-w-0 items-center gap-2 text-start">
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{bot.title}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {[
                run ? runStatusLabel(gt, run.status) : gt`No turns yet`,
                at ? formatRelativeTimeLabel(at, now, m) : null,
                host,
                connected ? null : gt`Offline`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          {approval ? (
            <Badge variant="warning">
              <T>Approval pending</T>
            </Badge>
          ) : input ? (
            <Badge variant="info">
              <T>Needs input</T>
            </Badge>
          ) : null}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {open ? (
            <BotActivityDetails
              threadRef={scopeThreadRef(bot.environmentId, bot.id)}
              pendingInSubagent={bot.pendingSubagentRequest != null}
              connected={connected}
              now={now}
            />
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function BotActivityDetails({
  threadRef,
  pendingInSubagent,
  connected,
  now,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly pendingInSubagent: boolean;
  readonly connected: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const summaries = useThreadCheckpointSummaries(threadRef);
  const history = useThreadHistory(threadRef);
  const error = useThreadError(threadRef);
  const turns = projection === null ? [] : recentBotTurns(projection);
  const { files, partial } = touchedBotFiles(summaries);
  const requests = (projection?.runtimeRequests ?? []).filter(
    (request) => request.status === "pending" && request.kind !== "auth_refresh",
  );
  return (
    <div className="space-y-3 ps-6 pt-3 text-xs">
      <dl className="space-y-3">
        {requests.length > 0 || pendingInSubagent ? (
          <Detail label={gt`Waiting on you`}>
            <ul className="space-y-1">
              {requests.map((request) => (
                <li key={request.id}>
                  {request.kind === "user_input" ? gt`Question` : gt`Approval request`}
                </li>
              ))}
              {pendingInSubagent ? (
                <li>
                  <T>Request from a subagent</T>
                </li>
              ) : null}
            </ul>
          </Detail>
        ) : null}
        <Detail label={gt`Usage, last 30 days`}>
          <BotUsage threadRef={threadRef} connected={connected} now={now} />
        </Detail>
        {projection === null ? (
          <Detail label={gt`Recent turns`}>
            {error ??
              (connected ? gt`Loading…` : gt`Connect this machine to load the thread history.`)}
          </Detail>
        ) : (
          <>
            <Detail label={gt`Recent turns`}>
              {turns.length === 0 ? (
                <T>No turns yet</T>
              ) : (
                <ul className="space-y-1">
                  {turns.map((turn) => (
                    <li key={turn.runId} className="flex min-w-0 gap-3">
                      <span className="min-w-0 flex-1 truncate text-foreground" dir="auto">
                        {turn.prompt ?? gt`Message not loaded`}
                      </span>
                      <span className="shrink-0">
                        {runStatusLabel(gt, turn.status)} ·{" "}
                        {formatRelativeTimeLabel(turn.at, now, m)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Detail>
            <Detail label={gt`Files changed`}>
              {files.length === 0 ? (
                <T>No file changes recorded</T>
              ) : (
                <ul className="space-y-1">
                  {files.slice(0, FILE_LIMIT).map((file) => (
                    <li key={file.path} className="flex min-w-0 gap-3">
                      <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                        {file.path}
                      </span>
                      <span className="shrink-0 font-mono">
                        <DiffStatLabel additions={file.additions} deletions={file.deletions} />
                      </span>
                    </li>
                  ))}
                  {files.length > FILE_LIMIT ? (
                    <li>{gt`${{ count: files.length - FILE_LIMIT }} more`}</li>
                  ) : null}
                </ul>
              )}
              {partial || history.hasMoreHistory ? (
                <p className="mt-1">
                  <T>Older turns or files are left out.</T>
                </p>
              ) : null}
            </Detail>
          </>
        )}
      </dl>
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(threadRef)}
        className="text-foreground underline underline-offset-2"
      >
        <T>Open thread</T>
      </Link>
    </div>
  );
}

function BotUsage({
  threadRef,
  connected,
  now,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly connected: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const canRead = useEnvironmentScope(threadRef.environmentId, AuthDiagnosticsReadScope);
  const day = (at: number) => UsageDay.make(new Date(at).toISOString().slice(0, 10));
  const query = useEnvironmentQuery(
    connected && canRead
      ? serverEnvironment.usageDetails({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            sinceDay: day(now - (USAGE_DAYS - 1) * 86_400_000),
            untilDay: day(now),
            offset: 0,
            limit: 1,
            sort: "day",
            descending: true,
          },
        })
      : null,
    m,
  );
  if (!connected) return <T>Not available offline</T>;
  if (!canRead) return <T>This connection cannot read usage.</T>;
  if (query.data === null) return query.error ?? gt`Loading…`;
  const { totals } = query.data;
  if (totals.records === 0) return <T>No usage recorded</T>;
  const input = formatTokens(
    totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens,
    locale,
  );
  const output = formatTokens(totals.outputTokens, locale);
  const cost = formatUsd(totals.costUsd, locale);
  return (
    <>
      <span className="text-foreground tabular-nums">
        {gt`${{ input }} tokens in, ${{ output }} out`}
      </span>
      {" · "}
      {totals.unpricedRecords > 0
        ? gt`at least ${{ cost }} at API list prices`
        : gt`about ${{ cost }} at API list prices`}
    </>
  );
}

function Detail({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <dt className="font-medium text-foreground">{label}</dt>
      <dd className="min-w-0 text-muted-foreground">{children}</dd>
    </div>
  );
}

function runStatusLabel(gt: ReturnType<typeof useGT>, status: OrchestrationV2RunStatus): string {
  switch (status) {
    case "completed":
      return gt`Completed`;
    case "failed":
      return gt({ context: "agent turn state" })`Failed`;
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return gt({ context: "agent turn state" })`Stopped`;
    case "queued":
      return gt`Queued`;
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return gt`Working`;
  }
}
