import type { GitHubActionWatch, ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";
import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { msg, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClockIcon,
  OctagonXIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";
import { MessageCopyButton } from "./MessageCopyButton";
import { isComposerWatch } from "./composerWatches";

const FAILED = {
  label: msg({ context: "check status" })`Failed`,
  Icon: CircleXIcon,
  className: "text-destructive",
};
const RUNNING = {
  label: msg({ context: "check status" })`Running`,
  Icon: Spinner,
  className: "text-muted-foreground",
};
const QUEUED = {
  label: msg({ context: "check status" })`Queued`,
  Icon: ClockIcon,
  className: "text-muted-foreground",
};
const AWAITING_ACTION = {
  label: msg("Awaiting action"),
  Icon: CircleDotIcon,
  className: "text-warning",
};

function watchStatus({ snapshot, watch }: ThreadPullRequestLink) {
  if (snapshot?.state === "open") {
    if (snapshot.mergeability === "conflicting")
      return { label: msg("Has conflicts"), priority: 0, tone: "text-destructive" };
    if (snapshot.checksState === "failing")
      return {
        label: msg("Checks failed"),
        compact: FAILED.label,
        priority: 0,
        tone: "text-destructive",
      };
    if (snapshot.reviewDecision === "changes-requested")
      return { label: msg("Changes requested"), priority: 0, tone: "text-warning" };
    if (snapshot.rebaseRequired)
      return { label: msg("Awaiting action"), priority: 0, tone: "text-warning" };
    if (watch?.awaitingApproval?.length)
      return { label: msg("Awaiting approval"), priority: 0, tone: "text-warning" };
    if (snapshot.checksState === "pending")
      return { label: RUNNING.label, priority: 1, tone: "text-muted-foreground" };
    if (snapshot.checksState === "passing")
      return {
        label: msg("All checks passed"),
        compact: msg({ context: "check status" })`Passed`,
        priority: 3,
        tone: "text-success",
      };
  }
  return { label: msg("Watching"), priority: 2, tone: "text-muted-foreground" };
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
      return {
        label: msg({ context: "check status" })`Passed`,
        Icon: CircleCheckIcon,
        className: "text-success",
      };
    case "failure":
    case "startup_failure":
      return FAILED;
    case "timed_out":
      return { ...FAILED, label: msg({ context: "check status" })`Timed out` };
    case "action_required":
      return AWAITING_ACTION;
    case "cancelled":
      return {
        label: msg({ context: "check status" })`Cancelled`,
        Icon: OctagonXIcon,
        className: "text-muted-foreground",
      };
    case "skipped":
      return {
        label: msg({ context: "check status" })`Skipped`,
        Icon: CircleSlashIcon,
        className: "text-muted-foreground",
      };
    case "unavailable":
      return {
        label: msg("Status unavailable"),
        Icon: CircleDashedIcon,
        className: "text-muted-foreground",
      };
    case "expired":
      return {
        label: msg("Tracking expired"),
        Icon: CircleDashedIcon,
        className: "text-muted-foreground",
      };
    default:
      return {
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

function CopyWatchStatus({
  name,
  accessibleName,
  status,
  sha,
  url,
}: {
  readonly name: string;
  readonly accessibleName: string;
  readonly status: string;
  readonly sha: string | null | undefined;
  readonly url: string;
}) {
  const gt = useGT();
  // Titles come from the repository. Keep them on one line, separate from the link.
  const title = name.replace(/\s+/g, " ").trim();
  const summary = [title, status, sha?.slice(0, 7)].filter(Boolean).join(" · ");
  return (
    <MessageCopyButton
      size="icon-xs"
      variant="ghost"
      label={gt`Copy status for ${{ name: accessibleName }}`}
      text={`${summary}\n${url}`}
    />
  );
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
  const [expanded, setExpanded] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  // A failure is worth the only visible line; otherwise show what is still pending.
  const headline =
    runs.find((run) => presentation(run).Icon === CircleXIcon) ??
    runs.find((run) => run.conclusion === null) ??
    runs[0];
  const watched = (pullRequests ?? [])
    .filter(isComposerWatch)
    .map((link) => ({ link, status: watchStatus(link) }));
  // Keep the expanded rows stationary as checks finish.
  const visibleWatches = expanded
    ? watched
    : watched.toSorted((a, b) => a.status.priority - b.status.priority).slice(0, 1);
  if (!headline && watched.length === 0) return null;
  const otherRuns = Math.max(0, runs.length - 1);
  const extra = otherRuns + Math.max(0, watched.length - 1);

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
  const toggle =
    extra > 0 ? (
      <Button
        size="xs"
        variant="ghost-muted"
        aria-expanded={expanded}
        aria-label={
          watched.length > 1 ? gt`More` : gt`Other workflow runs: ${{ count: otherRuns }}`
        }
        onClick={() => setExpanded(!expanded)}
      >
        <span className="text-xs font-normal">+{extra}</span>
        <ChevronDownIcon className={cn("size-3", !expanded && "rotate-180")} />
      </Button>
    ) : null;

  return (
    <ComposerBanner.Attachment className="group/github-actions @container/watches transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root
        data-github-action-status="true"
        width="content"
        // Keep dismiss targets still while labels and the number of watches change.
        className={cn(
          headline || expanded ? "w-72" : "w-60",
          headline && watched.length > 0 && "@min-[380px]/watches:w-[26rem]",
          "group-not-only/github-actions:w-full @max-[240px]/watches:[--composer-banner-icon-column:--spacing(4)]",
        )}
      >
        <div
          className={cn(
            "min-w-0 scrollbar-gutter-both",
            expanded
              ? "max-h-[30dvh] overflow-y-auto"
              : "flex flex-col @min-[380px]/watches:flex-row @min-[380px]/watches:items-center",
          )}
        >
          {visibleWatches.map(({ link, status }, index) => {
            const { number, repository, url, snapshot } = link;
            const key = pullRequestWatchTaskId(link);
            const title = `${repository}#${number}`;
            const label = m(status.label);
            return (
              <ComposerBanner.Row
                key={key}
                className={cn(
                  !expanded &&
                    headline &&
                    "@min-[380px]/watches:w-44 @min-[380px]/watches:shrink-0 @min-[380px]/watches:me-1 @min-[380px]/watches:pe-1 @min-[380px]/watches:border-e @min-[380px]/watches:border-border",
                )}
              >
                <ComposerBanner.Icon>
                  <PullRequestGlyph.pullRequest aria-hidden className={status.tone} />
                </ComposerBanner.Icon>
                <ComposerBanner.Content>
                  <SharedTooltipTrigger
                    label={[title, label, snapshot?.title].filter(Boolean).join(" · ")}
                    render={
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={title}
                        aria-description={label}
                        className={cn(
                          "truncate hover:underline",
                          !expanded && "max-w-full shrink-0",
                        )}
                      />
                    }
                  >
                    {expanded ? title : `#${number}`}
                  </SharedTooltipTrigger>
                  {expanded || !headline ? (
                    <span className="truncate text-muted-foreground">
                      {!expanded && status.compact ? m(status.compact) : label}
                    </span>
                  ) : null}
                </ComposerBanner.Content>
                <ComposerBanner.Actions className="flex-nowrap @max-[240px]/watches:gap-0">
                  {index === 0 ? toggle : null}
                  <CopyWatchStatus
                    name={snapshot?.title ? `${title} · ${snapshot.title}` : title}
                    accessibleName={title}
                    status={label}
                    sha={link.watch?.headSha}
                    url={url}
                  />
                  {canOperate ? (
                    <ComposerBanner.Dismiss
                      aria-label={gt`Stop watching #${{ number }}`}
                      disabled={removing.has(key)}
                      onClick={() => void stopWatching(link)}
                    />
                  ) : null}
                </ComposerBanner.Actions>
              </ComposerBanner.Row>
            );
          })}
          {(expanded ? runs : headline ? [headline] : []).map((run, index) => {
            const { Icon, className, label } = presentation(run);
            const status = m(label);
            const { tooltip, name: accessibleName, suffix } = runLabels(run, runs);
            return (
              <ComposerBanner.Row key={run.id}>
                <ComposerBanner.Icon>
                  <Icon aria-hidden className={cn("size-3", className)} />
                </ComposerBanner.Icon>
                <ComposerBanner.Content role="status" className="whitespace-nowrap">
                  <SharedTooltipTrigger
                    label={`${tooltip} · ${status}`}
                    render={
                      <a
                        href={run.url}
                        aria-label={accessibleName}
                        aria-description={status}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex min-w-0 items-center gap-1 rounded-sm hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      />
                    }
                  >
                    <span className="truncate">{run.name}</span>
                    {suffix ? (
                      <span className="shrink-0 max-w-full truncate font-mono text-2xs text-muted-foreground">
                        {suffix}
                      </span>
                    ) : null}
                  </SharedTooltipTrigger>
                  {suffix ? null : <ComposerBanner.Separator />}
                  <span className="max-w-1/2 flex-none truncate text-muted-foreground">
                    {status}
                  </span>
                </ComposerBanner.Content>
                <ComposerBanner.Actions className="flex-nowrap @max-[240px]/watches:gap-0">
                  {watched.length === 0 && index === 0 ? toggle : null}
                  <CopyWatchStatus
                    name={run.name}
                    accessibleName={accessibleName}
                    status={status}
                    sha={run.headSha}
                    url={run.url}
                  />
                  {canOperate ? (
                    <ComposerBanner.Dismiss
                      aria-label={gt`Stop tracking ${{ name: accessibleName }}`}
                      disabled={removing.has(run.id)}
                      onClick={() => void stopTracking(run.id)}
                    />
                  ) : null}
                </ComposerBanner.Actions>
              </ComposerBanner.Row>
            );
          })}
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
