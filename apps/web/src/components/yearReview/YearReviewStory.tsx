import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type WrappedYear,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CopyIcon,
  DownloadIcon,
  LockKeyholeIcon,
  RotateCcwIcon,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useRef, useState } from "react";

import { useTheme } from "~/hooks/useTheme";
import { writePngToClipboard } from "~/hooks/useCopyToClipboard";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { environmentCatalog } from "~/connection/catalog";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { expectsPrimaryEnvironment } from "~/state/shell";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { Button } from "../ui/button";
import { Dialog, DialogAction, DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  renderCardPng,
  YearReviewShareCard,
  type YearReviewCardContent,
  type YearReviewCardTile,
} from "./YearReviewShareCard";
import { closeYearReview, yearReviewYearFor } from "./yearReviewStore";
import {
  busiestIndex,
  clip,
  lateNightPrompts,
  yearReviewArchetype,
  yearReviewSlides,
  type YearReviewArchetype,
  type YearReviewSlide,
} from "./yearReviewStory.logic";

type GT = ReturnType<typeof useGT>;

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  ios: "iOS",
  android: "Android",
};

function formatters(locale: string | undefined) {
  const number = new Intl.NumberFormat(locale);
  const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  const hour = new Intl.DateTimeFormat(locale, { hour: "numeric" });
  const month = new Intl.DateTimeFormat(locale, { month: "long" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
  const day = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" });
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  return {
    number: (value: number) => number.format(value),
    compact: (value: number) => compact.format(value),
    percent: (value: number) => percent.format(value),
    hour: (value: number) => hour.format(new Date(2026, 0, 1, value)),
    month: (value: number) => month.format(new Date(2026, value, 1)),
    // 1 February 2026 was a Sunday, matching the server's Sunday-first index.
    weekday: (value: number) => weekday.format(new Date(2026, 1, 1 + value)),
    day: (iso: string) => {
      const [y, m, d] = iso.split("-").map(Number);
      return day.format(new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1));
    },
    list: (items: ReadonlyArray<string>) => list.format(items),
  };
}
type Format = ReturnType<typeof formatters>;

const providerName = (driver: ProviderDriverKind | null) =>
  driver === null ? null : (PROVIDER_DISPLAY_NAMES[driver] ?? driver);

function archetypeCopy(gt: GT, archetype: YearReviewArchetype, year: WrappedYear, f: Format) {
  switch (archetype) {
    case "nightOwl":
      return {
        title: gt`Night Owl`,
        subtitle: gt`${{ share: f.percent(lateNightPrompts(year) / year.rhythm.prompts) }} of your prompts went out between midnight and 5 AM.`,
      };
    case "conductor":
      return {
        title: gt`Conductor`,
        subtitle: gt`At your peak, ${{ count: f.number(year.agents.peakParallel) }} agents were working at once.`,
      };
    case "earlyBird":
      return {
        title: gt`Early Bird`,
        subtitle: gt`Your busiest hour started at ${{ hour: f.hour(busiestIndex(year.rhythm.promptsByHour) ?? 6) }}.`,
      };
    case "explorer":
      return {
        title: gt`Model Explorer`,
        subtitle: gt`You put ${{ count: f.number(year.models.distinctModels) }} different models to work.`,
      };
    case "shipper":
      return {
        title: gt`Shipper`,
        subtitle: gt`Pull requests merged from your threads: ${{ count: f.number(year.shipping.pullRequestsMerged) }}.`,
      };
    case "steady":
      return {
        title: gt`Steady Builder`,
        subtitle: gt`One prompt at a time, all year long.`,
      };
  }
}

/** Project names stay out of view unless the viewer turns them on. */
const projectLabel = (gt: GT, title: string, index: number, showNames: boolean) =>
  showNames ? title : gt`Project ${{ letter: String.fromCharCode(65 + index) }}`;

function cardContent(
  gt: GT,
  year: WrappedYear,
  f: Format,
  showNames: boolean,
): YearReviewCardContent {
  const { rhythm, models, agents, shipping } = year;
  const copy = archetypeCopy(gt, yearReviewArchetype(year), year, f);
  const hour = busiestIndex(rhythm.promptsByHour);
  const top = models.top[0];
  const candidates: ReadonlyArray<YearReviewCardTile | null> = [
    rhythm.prompts > 0 ? { label: gt`Prompts`, value: f.number(rhythm.prompts) } : null,
    rhythm.turns > 0 ? { label: gt`Agent turns`, value: f.number(rhythm.turns) } : null,
    top ? { label: gt`Top model`, value: clip(top.model, 18), mono: true } : null,
    hour !== null ? { label: gt`Peak hour`, value: f.hour(hour) } : null,
    rhythm.longestStreak > 1
      ? { label: gt`Longest streak (days)`, value: f.number(rhythm.longestStreak) }
      : null,
    year.git ? { label: gt`Commits`, value: f.number(year.git.commits) } : null,
    shipping.pullRequestsMerged > 0
      ? { label: gt`PRs merged`, value: f.number(shipping.pullRequestsMerged) }
      : null,
    agents.peakParallel > 1
      ? { label: gt`Agents at once`, value: f.number(agents.peakParallel) }
      : null,
  ];
  const topProject = year.projects.top[0];
  return {
    year: year.year,
    kicker: gt`Year in review`,
    title: copy.title,
    subtitle: copy.subtitle,
    tiles: candidates.filter((tile) => tile !== null),
    promptsByHour: rhythm.promptsByHour,
    footer: gt`Computed locally in p0code`,
    topProject:
      showNames && topProject ? gt`Most turns: ${{ project: clip(topProject.title, 24) }}` : null,
  };
}

function Rise({
  children,
  delay = 0,
  className,
}: {
  readonly children: ReactNode;
  readonly delay?: 0 | 1 | 2 | 3;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "motion-safe:animate-wrapped-rise",
        delay === 1 && "[--wrapped-delay:90ms]",
        delay === 2 && "[--wrapped-delay:180ms]",
        delay === 3 && "[--wrapped-delay:270ms]",
        className,
      )}
    >
      {children}
    </div>
  );
}

function Kicker({ children }: { readonly children: ReactNode }) {
  return <p className="font-medium text-primary text-xs uppercase tracking-widest">{children}</p>;
}

function BigNumber({ value, label }: { readonly value: string; readonly label: ReactNode }) {
  return (
    <div>
      <p className="font-semibold text-6xl tabular-nums tracking-tight sm:text-7xl">{value}</p>
      <p className="mt-1 text-lg text-muted-foreground">{label}</p>
    </div>
  );
}

function StatGrid({
  stats,
}: {
  readonly stats: ReadonlyArray<{ readonly label: string; readonly value: string } | null>;
}) {
  const shown = stats.filter((stat) => stat !== null);
  if (shown.length === 0) return null;
  return (
    <dl className="grid grid-cols-2 gap-2">
      {shown.map((stat) => (
        <div key={stat.label} className="rounded-xl bg-foreground/[0.045] px-3 py-2.5">
          <dt className="text-muted-foreground text-xs">{stat.label}</dt>
          <dd className="mt-0.5 font-semibold text-xl tabular-nums">{stat.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Bars({
  counts,
  highlight,
  labels,
}: {
  readonly counts: ReadonlyArray<number>;
  readonly highlight: (index: number) => boolean;
  readonly labels: ReadonlyArray<{ readonly index: number; readonly text: string }>;
}) {
  const max = Math.max(1, ...counts);
  return (
    <div aria-hidden>
      <div className="flex h-28 items-end gap-0.75">
        {counts.map((count, index) => (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- the position is the identity
            key={index}
            className={cn(
              "min-w-0 flex-1 origin-bottom rounded-t-xs motion-safe:animate-wrapped-grow",
              highlight(index) ? "bg-primary" : "bg-foreground/15",
            )}
            style={{ height: `${Math.max(3, (count / max) * 100)}%` }}
          />
        ))}
      </div>
      <div className="relative mt-1.5 h-4 text-2xs text-muted-foreground">
        {labels.map((label) => (
          <span
            key={label.index}
            className="absolute -translate-x-1/2 whitespace-nowrap"
            style={{ left: `${((label.index + 0.5) / counts.length) * 100}%` }}
          >
            {label.text}
          </span>
        ))}
      </div>
    </div>
  );
}

function RankedList({
  rows,
}: {
  readonly rows: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly detail: string | null;
    readonly value: number;
    readonly mono?: boolean;
  }>;
}) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  return (
    <ol className="flex flex-col gap-2">
      {rows.map((row, index) => (
        <li key={row.key} className="flex flex-col gap-1">
          <div className="flex items-baseline gap-2 text-sm">
            <span className="w-4 shrink-0 text-muted-foreground tabular-nums">{index + 1}</span>
            <span className={cn("min-w-0 flex-1 truncate", row.mono && "font-mono text-xs")}>
              {row.label}
            </span>
            {row.detail === null ? null : (
              <span className="shrink-0 text-muted-foreground text-xs">{row.detail}</span>
            )}
          </div>
          <div className="ms-6 h-1.5 overflow-hidden rounded-full bg-foreground/10">
            <div
              className="h-full origin-left rounded-full bg-primary motion-safe:animate-wrapped-grow-x"
              style={{ width: `${(row.value / max) * 100}%` }}
            />
          </div>
        </li>
      ))}
    </ol>
  );
}

function SlideBody({
  slide,
  year,
  f,
  showNames,
  setShowNames,
}: {
  readonly slide: YearReviewSlide;
  readonly year: WrappedYear;
  readonly f: Format;
  readonly showNames: boolean;
  readonly setShowNames: (value: boolean) => void;
}) {
  const gt = useGT();
  const { rhythm, models, projects, agents, devices, shipping } = year;
  switch (slide) {
    case "intro":
      return (
        <>
          <Rise>
            <Kicker>
              <T>Year in review</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <h2 className="font-semibold text-5xl tracking-tight sm:text-6xl">
              <T>
                Your{" "}
                <span className="text-primary">
                  <Var>{year.year}</Var>
                </span>{" "}
                in p0code
              </T>
            </h2>
          </Rise>
          <Rise delay={2}>
            <p className="text-lg text-muted-foreground">
              <T>The threads, agents, models and code that made up your year.</T>
            </p>
          </Rise>
          <Rise delay={3} className="mt-auto">
            <PrivacyNote />
          </Rise>
        </>
      );
    case "volume":
      return (
        <>
          <Rise>
            <Kicker>
              <T>The big picture</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber value={f.number(rhythm.prompts)} label={<T>prompts sent</T>} />
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                rhythm.threads > 0 ? { label: gt`Threads`, value: f.number(rhythm.threads) } : null,
                rhythm.turns > 0 ? { label: gt`Agent turns`, value: f.number(rhythm.turns) } : null,
                rhythm.messages > 0
                  ? { label: gt`Messages`, value: f.number(rhythm.messages) }
                  : null,
                rhythm.activeDays > 0
                  ? { label: gt`Active days`, value: f.number(rhythm.activeDays) }
                  : null,
              ]}
            />
          </Rise>
        </>
      );
    case "rhythm": {
      const month = busiestIndex(rhythm.promptsByMonth);
      const weekday = busiestIndex(rhythm.promptsByWeekday);
      return (
        <>
          <Rise>
            <Kicker>
              <T>Your rhythm</T>
            </Kicker>
          </Rise>
          {month === null ? null : (
            <Rise delay={1}>
              <h2 className="font-semibold text-4xl tracking-tight">
                {gt`${{ month: f.month(month) }} was your busiest month.`}
              </h2>
            </Rise>
          )}
          <Rise delay={2}>
            <Bars
              counts={rhythm.promptsByMonth}
              highlight={(index) => index === month}
              labels={[0, 3, 6, 9].map((index) => ({
                index,
                text: f.month(index).slice(0, 3),
              }))}
            />
          </Rise>
          <Rise delay={3}>
            <StatGrid
              stats={[
                rhythm.longestStreak > 1
                  ? {
                      label: gt`Longest streak`,
                      value: gt`${plural(
                        { count: rhythm.longestStreak },
                        {
                          one: part`${{ count: rhythm.longestStreak }} day`,
                          other: part`${{ count: rhythm.longestStreak }} days`,
                        },
                      )}`,
                    }
                  : null,
                weekday === null ? null : { label: gt`Favorite day`, value: f.weekday(weekday) },
                rhythm.busiestDay === null
                  ? null
                  : { label: gt`Biggest day`, value: f.day(rhythm.busiestDay.date) },
                rhythm.busiestDay === null
                  ? null
                  : {
                      label: gt`Prompts that day`,
                      value: f.number(rhythm.busiestDay.prompts),
                    },
              ]}
            />
          </Rise>
        </>
      );
    }
    case "clock": {
      const hour = busiestIndex(rhythm.promptsByHour);
      const late = lateNightPrompts(year);
      return (
        <>
          <Rise>
            <Kicker>
              <T>After hours</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            {late > 0 ? (
              <BigNumber
                value={f.number(late)}
                label={<T>prompts sent between midnight and 5 AM</T>}
              />
            ) : (
              <h2 className="font-semibold text-4xl tracking-tight">
                <T>You kept your agents on a daytime schedule.</T>
              </h2>
            )}
          </Rise>
          <Rise delay={2}>
            <Bars
              counts={rhythm.promptsByHour}
              highlight={(index) =>
                index === hour || (index < 5 && rhythm.promptsByHour[index]! > 0)
              }
              labels={[0, 6, 12, 18].map((index) => ({ index, text: f.hour(index) }))}
            />
          </Rise>
          {hour === null ? null : (
            <Rise delay={3}>
              <StatGrid
                stats={[
                  { label: gt`Peak hour`, value: f.hour(hour) },
                  {
                    label: gt`Night share`,
                    value: f.percent(late / Math.max(1, rhythm.prompts)),
                  },
                ]}
              />
            </Rise>
          )}
        </>
      );
    }
    case "models": {
      const top = models.top[0]!;
      const provider = providerName(top.driver);
      return (
        <>
          <Rise>
            <Kicker>
              <T>Your models</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <p className="text-muted-foreground">
              <T>Most-used model</T>
            </p>
            <p className="break-all font-mono font-semibold text-3xl tracking-tight">{top.model}</p>
            {provider === null ? null : (
              <p className="mt-1 text-muted-foreground text-sm">{gt({
                context: "caption under a model id: the provider that ran it",
              })`with ${{ provider }}`}</p>
            )}
          </Rise>
          <Rise delay={2}>
            <RankedList
              rows={models.top.map((entry) => ({
                key: entry.model,
                label: entry.model,
                detail: f.number(entry.turns),
                value: entry.turns,
                mono: true,
              }))}
            />
          </Rise>
          <Rise delay={3}>
            <StatGrid
              stats={[
                { label: gt`Models used`, value: f.number(models.distinctModels) },
                models.providers.length > 0
                  ? { label: gt`Providers`, value: f.number(models.providers.length) }
                  : null,
              ]}
            />
          </Rise>
        </>
      );
    }
    case "tokens": {
      const tokens = models.tokens!;
      return (
        <>
          <Rise>
            <Kicker>
              <T>Tokens</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber
              value={f.compact(tokens.input + tokens.output)}
              label={<T>tokens through your agents</T>}
            />
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                { label: gt`Written by agents`, value: f.compact(tokens.output) },
                tokens.input > 0
                  ? {
                      label: gt`Read from cache`,
                      value: f.percent(tokens.cachedInput / tokens.input),
                    }
                  : null,
              ]}
            />
          </Rise>
          <Rise delay={3}>
            <p className="text-muted-foreground text-sm">
              <T>Main-agent usage your providers reported, the same totals as the Usage page.</T>
            </p>
          </Rise>
        </>
      );
    }
    case "projects":
      return (
        <>
          <Rise>
            <Kicker>
              <T>Where the work happened</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber value={f.number(projects.active)} label={<T>projects with agent turns</T>} />
          </Rise>
          <Rise delay={2}>
            <RankedList
              rows={projects.top.map((entry, index) => ({
                key: `${index}`,
                label: projectLabel(gt, entry.title, index, showNames),
                detail: f.number(entry.turns),
                value: entry.turns,
              }))}
            />
          </Rise>
          <Rise delay={3}>
            <ProjectNamesToggle checked={showNames} onCheckedChange={setShowNames} />
          </Rise>
        </>
      );
    case "git": {
      const git = year.git!;
      return (
        <>
          <Rise>
            <Kicker>
              <T>Commits</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber value={f.number(git.commits)} label={<T>commits you authored</T>} />
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                git.additions === null
                  ? null
                  : { label: gt`Lines added`, value: `+${f.compact(git.additions)}` },
                git.deletions === null
                  ? null
                  : { label: gt`Lines removed`, value: `−${f.compact(git.deletions)}` },
                { label: gt`Repositories`, value: f.number(git.repositories) },
              ]}
            />
          </Rise>
          <Rise delay={3}>
            <p className="text-muted-foreground text-sm">
              <T>
                From local git history in your projects, matched to each repository's own author
                email. The email is never shown or sent.
              </T>
            </p>
          </Rise>
        </>
      );
    }
    case "agents":
      return (
        <>
          <Rise>
            <Kicker>
              <T>Your agent team</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber
              value={f.number(agents.peakParallel)}
              label={<T>agents running at once, at your peak</T>}
            />
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                agents.delegated > 0
                  ? { label: gt`Delegated tasks`, value: f.number(agents.delegated) }
                  : null,
                agents.nativeSubagents > 0
                  ? { label: gt`Provider subagents`, value: f.number(agents.nativeSubagents) }
                  : null,
                agents.judgesPanels > 0
                  ? { label: gt`Judges panels`, value: f.number(agents.judgesPanels) }
                  : null,
                agents.worktrees > 0
                  ? { label: gt`Worktrees`, value: f.number(agents.worktrees) }
                  : null,
              ]}
            />
          </Rise>
        </>
      );
    case "devices": {
      const platforms = devices.platforms.map((platform) => PLATFORM_NAMES[platform] ?? platform);
      return (
        <>
          <Rise>
            <Kicker>
              <T>Everywhere</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            {platforms.length > 1 ? (
              <h2 className="font-semibold text-4xl tracking-tight">
                {gt`You drove p0code from ${{ platforms: f.list(platforms) }}.`}
              </h2>
            ) : (
              <h2 className="font-semibold text-4xl tracking-tight">
                <T>Your agents followed you around.</T>
              </h2>
            )}
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                devices.mobilePrompts > 0
                  ? { label: gt`Prompts from a phone`, value: f.number(devices.mobilePrompts) }
                  : null,
                devices.linkedEnvironments > 0
                  ? {
                      label: gt`Linked machines`,
                      value: f.number(devices.linkedEnvironments),
                    }
                  : null,
                agents.crossMachineTasks > 0
                  ? {
                      label: gt`Tasks from other machines`,
                      value: f.number(agents.crossMachineTasks),
                    }
                  : null,
              ]}
            />
          </Rise>
        </>
      );
    }
    case "shipping":
      return (
        <>
          <Rise>
            <Kicker>
              <T>Shipped</T>
            </Kicker>
          </Rise>
          <Rise delay={1}>
            <BigNumber
              value={f.number(shipping.pullRequestsMerged)}
              label={<T>pull requests merged from your threads</T>}
            />
          </Rise>
          <Rise delay={2}>
            <StatGrid
              stats={[
                shipping.pullRequestsOpened > 0
                  ? {
                      label: gt`Opened from p0code`,
                      value: f.number(shipping.pullRequestsOpened),
                    }
                  : null,
              ]}
            />
          </Rise>
        </>
      );
    case "summary":
      return null;
  }
}

function PrivacyNote() {
  return (
    <p className="flex items-start gap-2 text-muted-foreground text-sm">
      <LockKeyholeIcon className="mt-0.5 size-4 shrink-0" />
      <T>
        Computed on the machine that runs your p0code server, from its own history. Nothing is
        uploaded.
      </T>
    </p>
  );
}

function ProjectNamesToggle({
  checked,
  onCheckedChange,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-3 text-sm">
      <Switch size="sm" checked={checked} onCheckedChange={onCheckedChange} />
      <span className="min-w-0">
        <T>Show project names</T>
      </span>
    </label>
  );
}

function Summary({
  year,
  f,
  showNames,
  setShowNames,
}: {
  readonly year: WrappedYear;
  readonly f: Format;
  readonly showNames: boolean;
  readonly setShowNames: (value: boolean) => void;
}) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const svgRef = useRef<SVGSVGElement>(null);
  const content = cardContent(gt, year, f, showNames);
  const fileName = `p0code-year-in-review-${year.year}.png`;
  const png = () => {
    const svg = svgRef.current;
    return svg === null ? Promise.reject(new Error("The card is not ready.")) : renderCardPng(svg);
  };
  const failed = (title: string) => () => {
    toastManager.add({ type: "error", title });
  };
  const download = () => {
    void png()
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = fileName;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      })
      .catch(failed(gt`Could not save the card`));
  };
  const copy = () => {
    const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
    const written = desktop
      ? png().then(async (blob) => {
          await desktop.writeClipboardPng(new Uint8Array(await blob.arrayBuffer()));
        })
      : writePngToClipboard(png);
    void written
      .then(() => toastManager.add({ type: "success", title: gt`Card copied` }))
      .catch(failed(gt`Could not copy the card`));
  };
  return (
    <>
      <Rise>
        <Kicker>
          <T>Your year</T>
        </Kicker>
      </Rise>
      <Rise delay={1} className="flex min-h-0 flex-1 justify-center">
        <YearReviewShareCard
          content={content}
          appearance={resolvedTheme}
          svgRef={svgRef}
          className="h-auto max-h-full w-auto max-w-full drop-shadow-lg"
        />
      </Rise>
      <Rise delay={2} className="flex flex-col gap-3">
        <ProjectNamesToggle checked={showNames} onCheckedChange={setShowNames} />
        <div className="flex gap-2">
          <Button className="flex-1" onClick={download}>
            <DownloadIcon />
            <T>Download PNG</T>
          </Button>
          <Button className="flex-1" variant="outline" onClick={copy}>
            <CopyIcon />
            <T>Copy image</T>
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          <T>No emails, paths, hostnames or keys go on the card.</T>
        </p>
      </Rise>
    </>
  );
}

function Story({ year }: { readonly year: WrappedYear }) {
  const gt = useGT();
  const f = formatters(useFormattingLocale());
  const slides = yearReviewSlides(year);
  const [index, setIndex] = useState(0);
  const [showNames, setShowNames] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const current = Math.min(index, slides.length - 1);
  const slide = slides[current]!;
  const go = (delta: number) =>
    setIndex((value) => Math.max(0, Math.min(slides.length - 1, value + delta)));

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      go(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      go(-1);
    }
  };
  // A tap on the left third goes back, anywhere else forward, like a story.
  const onTap = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest("button, a, input, label, [role=switch]")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    go(event.clientX < rect.left + rect.width * 0.3 ? -1 : 1);
  };

  return (
    <div
      ref={containerRef}
      className="flex min-h-0 flex-1 flex-col outline-none"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="flex gap-1 px-5 pt-4 pe-14" aria-hidden>
        {slides.map((name, position) => (
          <div
            key={name}
            className={cn(
              "h-1 flex-1 rounded-full transition-colors duration-300",
              position <= current ? "bg-foreground/80" : "bg-foreground/15",
            )}
          />
        ))}
      </div>
      <div
        key={slide}
        className="flex min-h-0 flex-1 cursor-pointer select-none flex-col gap-5 overflow-y-auto px-6 pt-6 pb-4"
        role="group"
        aria-roledescription={gt`slide`}
        aria-label={gt`${{ position: current + 1 }} of ${{ total: slides.length }}`}
        onClick={onTap}
      >
        {slide === "summary" ? (
          <Summary year={year} f={f} showNames={showNames} setShowNames={setShowNames} />
        ) : (
          <SlideBody
            slide={slide}
            year={year}
            f={f}
            showNames={showNames}
            setShowNames={setShowNames}
          />
        )}
      </div>
      <div className="flex items-center justify-between gap-2 px-5 pb-5">
        <Button
          variant="ghost"
          size="icon"
          aria-label={gt`Previous slide`}
          disabled={current === 0}
          onClick={() => go(-1)}
        >
          <ArrowLeftIcon />
        </Button>
        {current === slides.length - 1 ? (
          slides.length > 1 ? (
            <Button
              variant="ghost"
              onClick={() => {
                setIndex(0);
                containerRef.current?.focus();
              }}
            >
              <RotateCcwIcon />
              <T>Replay</T>
            </Button>
          ) : null
        ) : (
          <DialogAction
            onClick={() => {
              go(1);
              // The last slide swaps this button for Replay; keep focus where the arrow keys work.
              if (current + 1 === slides.length - 1) containerRef.current?.focus();
            }}
          >
            {current === 0 ? <T>Start</T> : <T>Next</T>}
            <ArrowRightIcon />
          </DialogAction>
        )}
      </div>
    </div>
  );
}

function EmptyYear({ year }: { readonly year: number }) {
  return (
    <div className="flex flex-1 flex-col gap-4 px-6 pt-10 pb-6">
      <Kicker>
        <T>Year in review</T>
      </Kicker>
      <h2 className="font-semibold text-4xl tracking-tight">
        <T>Nothing to look back on yet</T>
      </h2>
      <p className="text-muted-foreground">
        <T>
          Threads, agent turns and commits from <Var>{year}</Var> will show up here once there are
          some.
        </T>
      </p>
      <div className="mt-auto">
        <PrivacyNote />
      </div>
    </div>
  );
}

/** The dialog the story plays in; open while the root host has a request. */
export function YearReviewFrame({
  year,
  children,
}: {
  readonly year: number;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeYearReview();
      }}
    >
      <DialogPopup className="h-[min(44rem,calc(100dvh-2rem))] overflow-hidden sm:max-w-md max-sm:h-[calc(100dvh-3rem)]">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-linear-to-b from-primary/15 via-transparent via-40% to-transparent"
        />
        <DialogTitle className="sr-only">{gt`Year in review ${{ year }}`}</DialogTitle>
        <DialogDescription className="sr-only">
          <T>A year-in-review computed locally from your p0code history.</T>
        </DialogDescription>
        {children}
      </DialogPopup>
    </Dialog>
  );
}

/** The slides for one year's stats, or an empty state when the year has none. */
export function YearReviewContent({ year }: { readonly year: WrappedYear }) {
  return yearReviewSlides(year).length > 1 ? <Story year={year} /> : <EmptyYear year={year.year} />;
}

export function YearReviewStory({
  fallbackEnvironmentId,
}: {
  readonly fallbackEnvironmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  // A hosted client has no local server, so it reads from the first usable connection.
  const environmentId =
    localEnvironmentId ??
    fallbackEnvironmentId ??
    enabledEnvironmentIds(catalog).next().value ??
    null;
  const [input] = useState(() => ({
    year: yearReviewYearFor(new Date()),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  const query = useEnvironmentQuery<WrappedYear, unknown>(
    environmentId === null ? null : serverEnvironment.wrappedYear({ environmentId, input }),
  );
  const data = query.data;

  return (
    <YearReviewFrame year={input.year}>
      {data !== null ? (
        <YearReviewContent year={data} />
      ) : environmentId === null && catalog.isReady && !expectsPrimaryEnvironment() ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center">
          <p className="font-medium">{gt`This environment is not connected.`}</p>
        </div>
      ) : query.error !== null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="font-medium">
            <T>Your year could not be read.</T>
          </p>
          <p className="text-muted-foreground text-sm">{query.error}</p>
          <Button variant="outline" onClick={() => query.refresh()}>
            <RotateCcwIcon />
            <T>Try again</T>
          </Button>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-muted-foreground">
          <Spinner />
          <p className="text-sm">
            <T>Counting up your year…</T>
          </p>
        </div>
      )}
    </YearReviewFrame>
  );
}
