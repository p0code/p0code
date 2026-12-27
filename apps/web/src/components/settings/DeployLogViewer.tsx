import type { DeployRecord, DeploymentState, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import { type RefObject, useId, useRef, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { cn } from "~/lib/utils";
import { Input } from "../ui/input";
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
  const query = filter.trim().toLowerCase();
  const fullLog = logs.data?.join("\n") ?? "";
  const output = query
    ? fullLog
        .split("\n")
        .filter((line) => line.toLowerCase().includes(query))
        .join("\n")
    : fullLog;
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
        <div className="min-w-0 flex-1 max-sm:basis-full max-sm:pe-10">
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
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="search"
            aria-label={gt`Filter log lines`}
            placeholder={gt`Filter log lines`}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="min-w-0 flex-1 basis-36"
          />
          <Button
            variant="outline"
            onClick={() => {
              logs.refresh();
              status.refresh();
            }}
          >
            <RefreshCwIcon aria-hidden />
            {gt`Refresh`}
          </Button>
          <Button variant="outline" disabled={!output} onClick={() => copyToClipboard(output)}>
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            <span aria-live="polite">{isCopied ? gt`Copied` : gt`Copy`}</span>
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
        role="region"
        aria-labelledby={titleId}
        tabIndex={0}
        data-testid="thread-deploy-log"
        className="flex min-h-0 flex-1 flex-col-reverse overflow-auto overscroll-contain bg-background pb-safe outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <pre className="min-h-full shrink-0 px-4 py-4 font-mono text-sm leading-6 whitespace-pre-wrap wrap-anywhere select-text sm:px-6">
          {output ||
            (logs.error
              ? null
              : logs.isPending
                ? gt`Waiting for log lines…`
                : fullLog
                  ? gt`No matches found.`
                  : gt`No log lines yet.`)}
        </pre>
      </div>
    </DialogPopup>
  );
}
