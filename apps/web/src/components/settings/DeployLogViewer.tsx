import type { DeployRecord, DeploymentState, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  RefreshCwIcon,
} from "lucide-react";
import { type RefObject, useId, useRef, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { cn } from "~/lib/utils";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Button } from "../ui/button";
import { DialogDescription, DialogPopup, DialogTitle } from "../ui/dialog";

const STATE_DOT: Record<DeploymentState, string> = {
  queued: "bg-muted-foreground",
  building: "bg-info",
  ready: "bg-success",
  error: "bg-destructive",
  canceled: "bg-muted-foreground",
};

export function stateLabel(gt: ReturnType<typeof useGT>, state: DeploymentState): string {
  switch (state) {
    case "queued":
      return gt`Queued`;
    case "building":
      return gt`Building`;
    case "ready":
      return gt({ context: "deployment state" })`Ready`;
    case "error":
      return gt({ context: "deployment state" })`Failed`;
    case "canceled":
      return gt`Canceled`;
  }
}

function useDeployLogs(environmentId: EnvironmentId, { accountId, deploymentId }: DeployRecord) {
  return useEnvironmentQuery(
    deployEnvironment.logs({
      environmentId,
      input: { accountId, deploymentId, follow: true },
    }),
  );
}

export function FailureExcerpt({
  environmentId,
  deployment,
}: {
  readonly environmentId: EnvironmentId;
  readonly deployment: DeployRecord;
}) {
  const logs = useDeployLogs(environmentId, deployment);
  const excerpt = logs.data?.slice(-3).join("\n");
  return excerpt ? (
    <div className="flex max-h-20 flex-col-reverse overflow-hidden">
      <pre className="shrink-0 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere select-text">
        {excerpt}
      </pre>
    </div>
  ) : null;
}

export interface LogSelection {
  readonly deployment: DeployRecord;
  readonly accountName: string;
}

// Keep only offsets. A short query can match thousands of times in a single log line.
function findLogMatches(fullLog: string, query: string) {
  if (!query) return { output: fullLog, offsets: [] };
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, "iu");
  const output = fullLog
    .split("\n")
    .filter((line) => pattern.test(line))
    .join("\n");
  const offsets = Array.from(output.matchAll(new RegExp(literal, "giu")), (match) => match.index);
  return { output, offsets };
}

// Remount the marker for a deliberate step, not when the live log appends text.
function revealLogMatch(marker: HTMLElement | null) {
  marker?.scrollIntoView({ block: "center" });
}

export function DeployLogViewer({
  environmentId,
  deployment,
  accountName,
  triggerRef,
}: LogSelection & {
  readonly environmentId: EnvironmentId;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const gt = useGT();
  const titleId = useId();
  const outputRef = useRef<HTMLDivElement>(null);
  const logs = useDeployLogs(environmentId, deployment);
  const status = useEnvironmentQuery(
    deployEnvironment.deploymentStatus({
      environmentId,
      input: { accountId: deployment.accountId, deploymentId: deployment.deploymentId },
    }),
  );
  const state = status.data?.state ?? deployment.state;
  const [filter, setFilter] = useState("");
  const query = filter.trim();
  // Freeze the log while reading older lines, even if the live buffer rolls over.
  const [pausedLog, setPausedLog] = useState<string | null>(null);
  const fullLog = pausedLog ?? logs.data?.join("\n") ?? "";
  const { output, offsets } = findLogMatches(fullLog, query);
  const [selected, setSelected] = useState<number | null>(null);
  const current = Math.min(selected ?? offsets.length - 1, offsets.length - 1);
  const start = offsets[current];
  const jumpToLatest = () => {
    setPausedLog(null);
    setSelected(null);
    outputRef.current?.scrollTo({ top: 0 });
  };
  const step = (delta: 1 | -1) => {
    if (offsets.length) setSelected((current + delta + offsets.length) % offsets.length);
  };

  const [copyError, setCopyError] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => setCopyError(null),
    onError: (error) => setCopyError(error.message),
  });

  return (
    <DialogPopup
      className="h-[85dvh] max-w-6xl overflow-hidden max-sm:h-[calc(100dvh-3rem)]"
      initialFocus={outputRef}
      finalFocus={triggerRef}
    >
      <div className="flex max-h-[50dvh] shrink-0 flex-wrap items-center gap-x-4 gap-y-2 overflow-y-auto border-b px-4 py-3 sm:px-6 sm:py-4 sm:pe-14">
        <div className="relative min-w-0 flex-1 pe-10 max-sm:basis-full max-sm:pe-20">
          <DialogTitle id={titleId}>
            <span className="line-clamp-2">
              <T>
                Logs for <Var>{deployment.targetName}</Var>
              </T>
            </span>
          </DialogTitle>
          <DialogDescription className="mt-1">
            <span className="flex items-center gap-2">
              <span role="status" className="inline-flex shrink-0 items-center gap-1.5">
                <span aria-hidden className={cn("size-2 rounded-full", STATE_DOT[state])} />
                {stateLabel(gt, state)}
              </span>
              <span aria-hidden>·</span>
              <span className="truncate">{accountName}</span>
            </span>
          </DialogDescription>
          {pausedLog !== null ? (
            <div className="absolute end-0 top-1/2 -translate-y-1/2 max-sm:end-10">
              <Button
                variant="outline"
                size="icon-sm-pill"
                aria-label={gt`Jump to latest`}
                title={gt`Jump to latest`}
                onClick={() => {
                  jumpToLatest();
                  outputRef.current?.focus({ preventScroll: true });
                }}
              >
                <ArrowDownIcon aria-hidden />
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full">
          <InputGroup className="flex-1 basis-44 sm:basis-56">
            <InputGroupInput
              type="search"
              aria-label={gt`Filter log lines`}
              placeholder={gt`Filter log lines`}
              maxLength={4096}
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                jumpToLatest();
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                )
                  return;
                event.preventDefault();
                event.stopPropagation();
                step(event.shiftKey ? -1 : 1);
              }}
            />
            {query ? (
              <InputGroupAddon align="inline-end" inset="pill">
                <span
                  aria-live="polite"
                  className="text-xs tabular-nums text-muted-foreground"
                  dir="ltr"
                >
                  {current + 1}/{offsets.length}
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Previous match`}
                  disabled={!offsets.length}
                  onClick={() => step(-1)}
                >
                  <ChevronUpIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Next match`}
                  disabled={!offsets.length}
                  onClick={() => step(1)}
                >
                  <ChevronDownIcon />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          <Button
            variant="outline"
            onClick={() => {
              jumpToLatest();
              logs.refresh();
              status.refresh();
            }}
          >
            <RefreshCwIcon aria-hidden />
            <span className="max-md:sr-only">{gt`Refresh`}</span>
          </Button>
          <Button variant="outline" disabled={!output} onClick={() => copyToClipboard(output)}>
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            <span className="max-md:sr-only" aria-live="polite">
              {isCopied ? gt`Copied` : gt`Copy`}
            </span>
          </Button>
        </div>
      </div>
      {copyError || logs.error ? (
        <p
          role="alert"
          className="max-h-[20dvh] overflow-auto px-4 py-2 text-sm text-destructive-foreground wrap-anywhere sm:px-6"
        >
          {copyError ?? logs.error}
        </p>
      ) : null}
      {/* Anchor at the newest line without changing the order of selected or copied text. */}
      <div
        ref={outputRef}
        onScroll={(event) => {
          // In a reverse column, the bottom is zero and scrolling up makes scrollTop negative.
          setPausedLog(event.currentTarget.scrollTop < -1 ? fullLog : null);
        }}
        role="region"
        aria-labelledby={titleId}
        tabIndex={0}
        data-testid="thread-deploy-log"
        className="flex min-h-0 flex-1 flex-col-reverse overflow-auto overscroll-contain bg-background pb-safe outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <pre className="min-h-full shrink-0 px-4 py-4 font-mono text-sm leading-6 whitespace-pre-wrap wrap-anywhere select-text sm:px-6">
          {start !== undefined ? (
            <>
              {output.slice(0, start)}
              <mark
                key={`${query}:${selected}`}
                ref={revealLogMatch}
                className="rounded-xs bg-warning/40 text-foreground"
              >
                {output.slice(start, start + query.length)}
              </mark>
              {output.slice(start + query.length)}
            </>
          ) : (
            output ||
            (logs.error
              ? null
              : logs.isPending
                ? gt`Waiting for log lines…`
                : fullLog
                  ? gt`No matches found.`
                  : gt`No log lines yet.`)
          )}
        </pre>
      </div>
    </DialogPopup>
  );
}
