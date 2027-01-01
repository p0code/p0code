import type { GitHubActionWatch, ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";
import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { msg, useGT, useMessages } from "gt-react";
import {
  ChevronUpIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClockIcon,
  OctagonXIcon,
} from "lucide-react";
import { useState } from "react";

import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";
import { isComposerWatch } from "./composerWatches";

const FAILED = {
  group: "failed" as const,
  label: msg({ context: "check status" })`Failed`,
  Icon: CircleXIcon,
  className: "text-destructive",
};
const RUNNING = {
  group: "pending" as const,
  label: msg({ context: "check status" })`Running`,
  Icon: Spinner,
  className: "text-muted-foreground",
};
const QUEUED = {
  group: "pending" as const,
  label: msg({ context: "check status" })`Queued`,
  Icon: ClockIcon,
  className: "text-muted-foreground",
};
const AWAITING_ACTION = {
  group: "actionRequired" as const,
  label: msg("Awaiting action"),
  Icon: CircleDotIcon,
  className: "text-warning",
};

const PASSED = {
  group: "passed" as const,
  label: msg({ context: "check status" })`Passed`,
  Icon: CircleCheckIcon,
  className: "text-success",
};

function watchStatus({ snapshot, watch }: ThreadPullRequestLink) {
  if (snapshot?.state === "open") {
    if (snapshot.mergeability === "conflicting")
      return { ...AWAITING_ACTION, label: msg("Has conflicts"), className: "text-destructive" };
    if (snapshot.checksState === "failing")
      return { ...FAILED, label: msg("Checks failed"), compact: FAILED.label };
    if (snapshot.reviewDecision === "changes-requested")
      return { ...AWAITING_ACTION, label: msg("Changes requested") };
    if (snapshot.rebaseRequired) return AWAITING_ACTION;
    if (watch?.awaitingApproval?.length)
      return { ...AWAITING_ACTION, label: msg("Awaiting approval") };
    if (snapshot.checksState === "pending") return RUNNING;
    if (snapshot.checksState === "passing")
      return { ...PASSED, label: msg("All checks passed"), compact: PASSED.label };
  }
  return { label: msg("Watching"), group: "other" as const, className: "text-muted-foreground" };
}

function presentation(run: GitHubActionWatch) {
  switch (run.conclusion) {
    case null:
      if (run.status === "checking") return { ...RUNNING, label: msg("Checking…") };
      if (run.status === "waiting" || run.status === "action_required") return AWAITING_ACTION;
      return run.status === "queued" || run.status === "requested" || run.status === "pending"
        ? QUEUED
        : RUNNING;
    case "success":
      return PASSED;
    case "failure":
    case "startup_failure":
      return FAILED;
    case "timed_out":
      return { ...FAILED, label: msg({ context: "check status" })`Timed out` };
    case "action_required":
      return AWAITING_ACTION;
    case "cancelled":
      return {
        group: "other" as const,
        label: msg({ context: "check status" })`Cancelled`,
        Icon: OctagonXIcon,
        className: "text-muted-foreground",
      };
    case "skipped":
      return {
        group: "other" as const,
        label: msg({ context: "check status" })`Skipped`,
        Icon: CircleSlashIcon,
        className: "text-muted-foreground",
      };
    case "unavailable":
      return {
        group: "other" as const,
        label: msg("Status unavailable"),
        Icon: CircleDashedIcon,
        className: "text-muted-foreground",
      };
    case "expired":
      return {
        group: "other" as const,
        label: msg("Tracking expired"),
        Icon: CircleDashedIcon,
        className: "text-muted-foreground",
      };
    default:
      return {
        group: "other" as const,
        label: msg({ context: "check status" })`Completed`,
        Icon: CircleDashedIcon,
        className: "text-muted-foreground",
      };
  }
}

function runLabels(run: GitHubActionWatch, runs: ReadonlyArray<GitHubActionWatch>) {
  // The watch id identifies the command, not the GitHub run.
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)$/.exec(run.url);
  const source = match ? `${match[1]} #${match[2]}` : run.url;
  const sha = run.headSha.slice(0, 7);
  const peers = runs.filter((other) => other !== run && other.name === run.name);
  const detail = run.name === source ? source : `${run.name} · ${source}`;
  const tooltip = sha ? `${detail} · ${sha}` : detail;
  if (peers.length === 0) return { tooltip, name: run.name, suffix: null };
  if (sha && !peers.some((other) => other.headSha.startsWith(sha))) {
    return { tooltip, name: tooltip, suffix: sha };
  }
  const id = match?.[2];
  if (!id) return { tooltip, name: tooltip, suffix: source };
  const tail = id.slice(-5);
  const shorten = id.length > 6 && !peers.some((other) => other.url.endsWith(tail));
  return { tooltip, name: tooltip, suffix: shorten ? `#…${tail}` : `#${id}` };
}

/** Keep PRs and workflow runs together. Dismiss only the selected watch. */
export function GitHubActionStatus({
  threadRef,
  runs = [],
  pullRequests,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly runs: ReadonlyArray<GitHubActionWatch> | undefined;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const remove = useAtomCommand(threadEnvironment.removeGitHubAction);
  const setWatch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  const watched = (pullRequests ?? [])
    .filter(isComposerWatch)
    .map((link) => ({ link, status: watchStatus(link) }));
  const workflows = runs.map((run) => ({ run, status: presentation(run) }));
  const total = watched.length + workflows.length;
  if (!total) return null;
  const title =
    watched.length === 0
      ? gt`Workflow runs`
      : runs.length === 0
        ? gt`Pull requests`
        : gt({ context: "CI checks section" })`Checks`;

  // Only the summary changes priority. Keep the links and stop buttons in place as checks finish.
  const counts = { failed: 0, actionRequired: 0, pending: 0, passed: 0, other: 0 };
  for (const { status } of watched) counts[status.group]++;
  for (const { status } of workflows) counts[status.group]++;
  const { failed, actionRequired, pending, passed } = counts;
  const summary = () => {
    const pr = watched[0];
    const workflow = workflows[0];
    if (total === 1 && pr)
      return {
        Icon: PullRequestGlyph.pullRequest,
        tone: pr.status.className,
        label: `#${pr.link.number} · ${m("compact" in pr.status ? pr.status.compact : pr.status.label)}`,
      };
    if (total === 1 && workflow)
      return {
        Icon: workflow.status.Icon,
        tone: workflow.status.className,
        label: m(workflow.status.label),
      };
    if (failed)
      return {
        Icon: CircleXIcon,
        tone: "text-destructive",
        label: m(msg`${{ failed }} of ${{ total }} failing`),
      };
    if (actionRequired)
      return {
        Icon: CircleDotIcon,
        tone: "text-warning",
        label: m(msg`${{ actionRequired }} of ${{ total }} awaiting action`),
      };
    if (pending)
      return {
        Icon: Spinner,
        tone: "text-muted-foreground",
        label: gt`${{ pending }} of ${{ total }} pending`,
      };
    if (passed === total)
      return { Icon: CircleCheckIcon, tone: "text-success", label: gt`${{ count: total }} passed` };
    return { Icon: CircleDashedIcon, tone: "text-muted-foreground", label: `${title} · ${total}` };
  };
  const { Icon: SummaryIcon, tone, label: summaryLabel } = summary();

  const stopTracking = async (watchId: string) => {
    setRemoving((current) => new Set(current).add(watchId));
    const result = await remove({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, watchId },
    });
    if (result._tag === "Success") return;
    setRemoving((current) => new Set([...current].filter((id) => id !== watchId)));
  };

  const stopWatching = async (link: ThreadPullRequestLink) => {
    const key = pullRequestWatchTaskId(link);
    setRemoving((current) => new Set(current).add(key));
    const { host, repository, number } = link;
    await setWatch({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, host, repository, number, watching: false },
    });
    setRemoving((current) => new Set([...current].filter((id) => id !== key)));
  };

  return (
    <ComposerBanner.Attachment className="group/github-actions">
      <ComposerBanner.Root
        data-github-action-status="true"
        width="content"
        density="comfortable"
        className="group-not-only/github-actions:w-full"
      >
        <Popover>
          <ComposerBanner.Row
            render={<PopoverTrigger />}
            aria-label={
              summaryLabel.startsWith(title) ? summaryLabel : `${title} · ${summaryLabel}`
            }
          >
            <ComposerBanner.Icon>
              <SummaryIcon className={tone} />
            </ComposerBanner.Icon>
            <ComposerBanner.Content role="status">
              <span className="truncate tabular-nums">{summaryLabel}</span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <ChevronUpIcon
                aria-hidden
                className="mx-1 size-3 text-muted-foreground group-aria-expanded/banner-row:rotate-180"
              />
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
          <PopoverPopup
            initialFocus={(type) => type === "keyboard"}
            side="top"
            align="start"
            width="lg"
            padding="none"
            aria-label={title}
          >
            <div className="max-h-[min(24rem,50dvh)] divide-y divide-border/60 overflow-y-auto px-3 text-xs">
              {watched.map(({ link, status }) => {
                const { number, repository, url, snapshot } = link;
                const key = pullRequestWatchTaskId(link);
                const reference = `${repository}#${number}`;
                return (
                  <WatchRow
                    key={key}
                    icon={<PullRequestGlyph.pullRequest className={status.className} />}
                    label={m(status.label)}
                    url={url}
                    name={reference}
                    title={snapshot?.title || reference}
                    detail={snapshot?.title ? reference : null}
                    dismissLabel={gt`Stop watching #${{ number }}`}
                    disabled={removing.has(key)}
                    onDismiss={canOperate ? () => void stopWatching(link) : undefined}
                  />
                );
              })}
              {workflows.map(({ run, status }) => {
                const { name, tooltip, suffix } = runLabels(run, runs);
                return (
                  <WatchRow
                    key={run.id}
                    icon={<status.Icon className={status.className} />}
                    label={m(status.label)}
                    url={run.url}
                    name={name}
                    title={run.name}
                    tooltip={tooltip}
                    detail={suffix ?? run.headSha.slice(0, 7)}
                    dismissLabel={gt`Stop tracking ${{ name }}`}
                    disabled={removing.has(run.id)}
                    onDismiss={canOperate ? () => void stopTracking(run.id) : undefined}
                  />
                );
              })}
            </div>
          </PopoverPopup>
        </Popover>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function WatchRow({
  icon,
  label,
  url,
  name,
  title,
  tooltip,
  detail,
  dismissLabel,
  disabled,
  onDismiss,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly url: string;
  readonly name: string;
  readonly title: string;
  readonly tooltip?: string;
  readonly detail: string | null;
  readonly dismissLabel: string;
  readonly disabled: boolean;
  readonly onDismiss: (() => void) | undefined;
}) {
  return (
    <div className="flex items-center gap-2 py-2">
      <span aria-hidden className="shrink-0 [&>svg]:size-3.5">
        {icon}
      </span>
      <SharedTooltipTrigger
        label={tooltip ?? [title, detail].filter(Boolean).join(" · ")}
        render={
          <a
            href={url}
            aria-label={name}
            aria-description={label}
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-0 flex-1 rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        <span className="block wrap-anywhere font-medium">{title}</span>
        {detail ? (
          <span className="block truncate font-mono text-2xs text-muted-foreground">{detail}</span>
        ) : null}
      </SharedTooltipTrigger>
      <span className="max-w-1/3 text-end text-muted-foreground">{label}</span>
      {onDismiss ? (
        <ComposerBanner.Dismiss aria-label={dismissLabel} disabled={disabled} onClick={onDismiss} />
      ) : null}
    </div>
  );
}
