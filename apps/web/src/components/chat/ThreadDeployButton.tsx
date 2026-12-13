import { deployUrlHost, projectDeploySummary } from "@t3tools/client-runtime/state/deploy";
import type { DeploymentState, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react";
import { ExternalLinkIcon, RocketIcon } from "lucide-react";
import { useState } from "react";

import { linkedServerAccount, useDockerDeploySetup } from "../../hooks/useDockerDeploySetup";
import { deployEnvironment, useDeployOverview } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

const STATE_DOT: Record<DeploymentState, string> = {
  queued: "bg-muted-foreground",
  building: "bg-info",
  ready: "bg-success",
  error: "bg-destructive",
  canceled: "bg-muted-foreground",
};

const STATE_TONE: Record<DeploymentState, string> = {
  queued: "text-muted-foreground",
  building: "text-info",
  ready: "text-success",
  error: "text-destructive",
  canceled: "text-muted-foreground",
};

function stateLabel(gt: ReturnType<typeof useGT>, state: DeploymentState): string {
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

const failureText = (
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};

/**
 * The project's deploy status where the thread already is: the live URL, Deploy again, log lines
 * and rollback, without a trip through Settings. Projects with no target yet get the one-click
 * Docker path, named after the project.
 */
export function ThreadDeployButton({
  environmentId,
  projectId,
  projectTitle,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const overview = useDeployOverview(environmentId);
  const setupDocker = useDockerDeploySetup();
  const start = useAtomCommand(deployEnvironment.start, { reportFailure: false });
  const rollback = useAtomCommand(deployEnvironment.rollback, { reportFailure: false });
  const canDeploy = useAtomValue(deployEnvironment.start.permissionAtom(environmentId));
  const canMap = useAtomValue(deployEnvironment.mapProject.permissionAtom(environmentId));
  const canRollback = useAtomValue(deployEnvironment.rollback.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);

  const summary = projectDeploySummary(overview, projectId);
  const latest = summary?.latestDeployment ?? null;
  const status = useEnvironmentQuery(
    latest === null
      ? null
      : deployEnvironment.deploymentStatus({
          environmentId,
          input: { accountId: latest.accountId, deploymentId: latest.deploymentId },
        }),
  );
  const logs = useEnvironmentQuery(
    logsOpen && latest !== null
      ? deployEnvironment.logs({
          environmentId,
          input: {
            accountId: latest.accountId,
            deploymentId: latest.deploymentId,
            follow: true,
          },
        })
      : null,
  );
  const dockerProvider = overview?.providers.find(
    (provider) => provider.pluginId === "docker" && provider.running,
  );
  const serverAccount = overview === null ? undefined : linkedServerAccount(overview);
  if (
    overview === null ||
    (summary === null && dockerProvider === undefined && serverAccount === undefined)
  ) {
    return null;
  }
  const serverName = serverAccount?.label ?? serverAccount?.status.accountLabel ?? "";

  const state = status.data?.state ?? latest?.state ?? null;
  const url = status.data?.url ?? latest?.url ?? null;
  const host = deployUrlHost(url);
  const supportsRollback = summary?.provider?.supportedOperations?.includes("rollback") ?? true;
  // Docker and p0server keep only the previous image, so they cannot restore a chosen deployment.
  const targetsDeployment = !["docker", "p0server"].includes(summary?.account?.pluginId ?? "");

  const runStart = async (accountId: string) => {
    setBusy(true);
    setNote(null);
    const result = await start({
      environmentId,
      input: {
        projectId,
        accountId,
        environment: summary?.mapping.defaultEnvironment ?? "production",
        sourceKind: "local-build",
        sourceThreadId: threadId,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setNote(failureText(result, gt`The deploy did not start.`));
      return;
    }
    setNote(
      result.value._tag === "approval-required"
        ? gt`This thread needs Full access, so the deploy waits for approval in Settings → Deploy.`
        : gt`Deploy started.`,
    );
  };

  const runSetup = async (serverAccountId?: string) => {
    setBusy(true);
    setNote(null);
    const result = await setupDocker({
      environmentId,
      projectId,
      projectTitle,
      overview,
      threadId,
      ...(serverAccountId === undefined ? {} : { serverAccountId }),
    });
    setBusy(false);
    setNote(
      result._tag === "failed"
        ? result.message
        : result._tag === "approval-required"
          ? gt`This thread needs Full access, so the deploy waits for approval in Settings → Deploy.`
          : gt`Deploy started.`,
    );
  };

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="thread-deploy-button"
            aria-label={
              state === null
                ? gt`Deploy this project`
                : gt`Deployment: ${{ state: stateLabel(gt, state) }}`
            }
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <RocketIcon aria-hidden className="size-3.5" />
        {state === null ? null : (
          <>
            <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[state])} />
            <span className={cn("hidden sm:inline", STATE_TONE[state])}>
              {stateLabel(gt, state)}
            </span>
          </>
        )}
      </PopoverTrigger>
      <PopoverPopup width="md" side="bottom" align="end">
        <div className="space-y-3">
          <PopoverTitle>
            <T>Deploy</T>
          </PopoverTitle>
          {summary ? (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>
                <Var>{summary.providerLabel}</Var> · <Var>{summary.accountName}</Var>
              </p>
              <p>
                <Var>{summary.mapping.targetName}</Var> ·{" "}
                <Var>{summary.mapping.defaultEnvironment}</Var>
                {state === null ? null : (
                  <>
                    {" · "}
                    <span className={STATE_TONE[state]}>{stateLabel(gt, state)}</span>
                  </>
                )}
              </p>
              {url && host ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-foreground underline"
                >
                  {host}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>This project has no deploy target yet.</T>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {summary ? (
              <Button
                size="xs"
                disabled={busy || !canDeploy}
                onClick={() => void runStart(summary.mapping.accountId)}
              >
                <RocketIcon />
                {latest === null ? <T>Deploy</T> : <T>Deploy again</T>}
              </Button>
            ) : (
              <>
                {serverAccount ? (
                  <Button
                    size="xs"
                    disabled={busy || !canDeploy || !canMap}
                    onClick={() => void runSetup(serverAccount.id)}
                  >
                    <RocketIcon />
                    <T>
                      Deploy to <Var>{serverName}</Var>
                    </T>
                  </Button>
                ) : null}
                {dockerProvider ? (
                  <Button
                    size="xs"
                    variant={serverAccount ? "outline" : "default"}
                    disabled={busy || !canDeploy || !canMap}
                    onClick={() => void runSetup()}
                  >
                    {serverAccount ? null : <RocketIcon />}
                    <T>Deploy with Docker</T>
                  </Button>
                ) : null}
              </>
            )}
            {latest ? (
              <Button size="xs" variant="outline" onClick={() => setLogsOpen(!logsOpen)}>
                <T>Logs</T>
              </Button>
            ) : null}
            {latest && state === "ready" && supportsRollback ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !canRollback}
                onClick={async () => {
                  setBusy(true);
                  setNote(null);
                  const result = await rollback({
                    environmentId,
                    input: {
                      projectId,
                      ...(targetsDeployment ? { deploymentId: latest.deploymentId } : {}),
                    },
                  });
                  setBusy(false);
                  setNote(
                    result._tag === "Success"
                      ? gt`Rolled back to ${{ deployment: result.value.deploymentId }}.`
                      : failureText(result, gt`The rollback did not start.`),
                  );
                }}
              >
                <T>Roll back</T>
              </Button>
            ) : null}
          </div>
          {note ? (
            <p role="status" className="text-xs text-muted-foreground">
              {note}
            </p>
          ) : null}
          {logsOpen && latest ? (
            <pre className="max-h-56 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap">
              {(logs.data ?? []).length > 0
                ? (logs.data ?? []).join("\n")
                : (logs.error ?? gt`Waiting for log lines…`)}
            </pre>
          ) : null}
          {summary === null ? (
            <p className="text-xs text-muted-foreground">
              {serverAccount ? (
                <T>
                  Uploads the project to <Var>{serverName}</Var>, builds it there and gives it its
                  own HTTPS address. Uses the project's Dockerfile, or writes one for Next.js, Node
                  or a static folder.
                </T>
              ) : (
                <T>
                  Builds the project's Dockerfile, or writes one for Next.js, Node or a static
                  folder.
                </T>
              )}
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
