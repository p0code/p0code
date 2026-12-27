import type { GitHubActionWatch, ScopedThreadRef } from "@t3tools/contracts";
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
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";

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

/** The GitHub Actions runs this thread waits on, on one line until the user expands it. */
export function GitHubActionStatus({
  threadRef,
  runs,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly runs: ReadonlyArray<GitHubActionWatch> | undefined;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const remove = useAtomCommand(threadEnvironment.removeGitHubAction);
  const [expanded, setExpanded] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  // A failure is worth the only visible line; otherwise show what is still pending.
  const headline =
    runs?.find((run) => presentation(run).Icon === CircleXIcon) ??
    runs?.find((run) => run.conclusion === null) ??
    runs?.[0];
  if (runs === undefined || headline === undefined) return null;
  const others = runs.filter((run) => run !== headline);

  const stopTracking = async (watchId: string) => {
    setRemoving((current) => new Set(current).add(watchId));
    const result = await remove({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, watchId },
    });
    if (result._tag === "Success") return;
    setRemoving((current) => new Set([...current].filter((id) => id !== watchId)));
  };

  return (
    <ComposerBanner.Attachment className="group/github-actions transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root
        data-github-action-status="true"
        width="content"
        // Beside other notices it fills the row, so their joined edges line up.
        className="group-not-only/github-actions:w-full"
      >
        {(expanded ? [headline, ...others] : [headline]).map((run) => {
          const { Icon, className, label } = presentation(run);
          const { tooltip, name: accessibleName, suffix } = runLabels(run, runs);
          return (
            <ComposerBanner.Row key={run.id}>
              <ComposerBanner.Icon>
                <Icon aria-hidden className={cn("size-3", className)} />
              </ComposerBanner.Icon>
              <ComposerBanner.Content role="status" className="whitespace-nowrap">
                <SharedTooltipTrigger
                  label={tooltip}
                  render={
                    <a
                      href={run.url}
                      aria-label={accessibleName}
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
                <span
                  className={cn("flex-none text-muted-foreground", suffix && "max-w-1/2 truncate")}
                >
                  {m(label)}
                </span>
              </ComposerBanner.Content>
              <ComposerBanner.Actions className="flex-nowrap">
                {run === headline && others.length > 0 ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    aria-expanded={expanded}
                    aria-label={gt`Other workflow runs: ${{ count: others.length }}`}
                    onClick={() => setExpanded(!expanded)}
                  >
                    <span className="text-xs font-normal">+{others.length}</span>
                    <ChevronDownIcon className={cn("size-3", !expanded && "rotate-180")} />
                  </Button>
                ) : null}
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
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
