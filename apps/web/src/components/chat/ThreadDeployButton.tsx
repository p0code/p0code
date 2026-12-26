import {
  canDiscoverDeployTargets,
  deployUrlHost,
  projectDeploySummary,
} from "@t3tools/client-runtime/state/deploy";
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
import { deploymentMode } from "../settings/DeployDestination";
import { DeployExistingTargets } from "../settings/DeployExistingTargets";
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

/**
 * The deployment's log, subscribed only while the popover shows it. The column is reversed so it
 * opens scrolled to the newest lines, where a failed build says why.
 */
function DeployLog({
  environmentId,
  accountId,
  deploymentId,
}: {
  readonly environmentId: EnvironmentId;
  readonly accountId: string;
  readonly deploymentId: string;
}) {
  const gt = useGT();
  const logs = useEnvironmentQuery(
    deployEnvironment.logs({
      environmentId,
      input: { accountId, deploymentId, follow: true },
    }),
  );
  const lines = logs.data ?? [];
  return (
    <div
      data-testid="thread-deploy-log"
      className="flex max-h-56 flex-col-reverse overflow-auto rounded-md bg-muted/40 p-2"
    >
      <pre className="font-mono text-2xs whitespace-pre-wrap">
        {lines.length > 0 ? lines.join("\n") : (logs.error ?? gt`Waiting for log lines…`)}
      </pre>
    </div>
  );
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
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [hiddenFailureLog, setHiddenFailureLog] = useState<string | null>(null);

  const summary = projectDeploySummary(overview, projectId);
  const latest = summary?.latestDeployment ?? null;
  const needsLiveStatus =
    latest !== null && latest.state !== "ready" && latest.state !== "canceled";
  const status = useEnvironmentQuery(
    needsLiveStatus
      ? deployEnvironment.deploymentStatus({
          environmentId,
          input: { accountId: latest.accountId, deploymentId: latest.deploymentId },
        })
      : null,
  );
  // Docker rollback restores the previous image, so a ready provider is not enough: only the
  // mapped app's own canRollback says there is one (a first deploy has none to restore). That
  // list is polled, so fetch it only for this project's Docker app, in a ready/failed state,
  // and only while the popover is open.
  const isDockerDeployment =
    summary !== null &&
    latest !== null &&
    latest.pluginId === "docker" &&
    summary.account?.pluginId === "docker" &&
    summary.mapping.targetKind === "docker-app";
  const liveState = status.data?.state ?? latest?.state ?? null;
  const needsDockerApps =
    popoverOpen && isDockerDeployment && (liveState === "ready" || liveState === "error");
  const dockerApps = useEnvironmentQuery(
    needsDockerApps ? deployEnvironment.dockerApps({ environmentId, input: {} }) : null,
  );
  const dockerProvider = overview?.providers.find(
    (provider) =>
      provider.pluginId === "docker" &&
      provider.running &&
      overview.accounts.some(
        (account) =>
          account.pluginId === "docker" &&
          account.enabled !== false &&
          account.status.state === "linked",
      ),
  );
  const serverAccount = overview === null ? undefined : linkedServerAccount(overview);
  const canDiscover = summary === null && canDiscoverDeployTargets(overview);
  if (
    overview === null ||
    (summary === null &&
      dockerProvider === undefined &&
      serverAccount === undefined &&
      !canDiscover)
  ) {
    return null;
  }
  const serverName = serverAccount?.label ?? serverAccount?.status.accountLabel ?? "";

  const state = status.data?.state ?? latest?.state ?? null;
  const url = status.data?.url ?? latest?.url ?? null;
  // Progress while it builds, or why it failed; written by the provider, so it stays English.
  const statusMessage =
    state === "ready" && latest?.pluginId !== "p0server" ? null : (status.data?.message ?? null);
  // A failed deploy opens its log, since that is where the build says what went wrong.
  const showLog =
    latest !== null &&
    (logsOpen || (state === "error" && hiddenFailureLog !== latest.deploymentId));
  const host = deployUrlHost(url);
  const supportsRollback = summary?.provider?.supportedOperations?.includes("rollback") ?? true;
  // Docker and p0server keep only the previous image, so they cannot restore a chosen deployment.
  const targetsDeployment = !["docker", "p0server"].includes(summary?.account?.pluginId ?? "");
  // The mapped app alone decides Docker rollback. While its list is still pending (or it
  // failed to load) there is no app to read, so Docker rollback stays hidden rather than
  // falling back to the provider flag that also shows on a first deploy.
  const dockerApp =
    summary !== null && isDockerDeployment
      ? (dockerApps.data?.apps.find((app) => app.name === summary.mapping.targetId) ?? null)
      : null;
  const showRollback =
    latest !== null &&
    supportsRollback &&
    (isDockerDeployment
      ? (state === "ready" || state === "error") && (dockerApp?.canRollback ?? false)
      : state === "ready");

  const uploading = (server: string | null) =>
    server === null
      ? gt`Starting the deploy…`
      : gt`Packing the project and uploading it to ${{ server }}…`;
  const summaryServer = summary?.account?.pluginId === "p0server" ? summary.accountName : null;

  const runStart = async (accountId: string) => {
    setBusy(true);
    setLogsOpen(false);
    setNote(uploading(summaryServer));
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
        ? gt`This deployment needs approval in Project settings.`
        : gt`Deploy started.`,
    );
  };

  const runSetup = async (serverAccountId?: string) => {
    setBusy(true);
    setNote(uploading(serverAccountId === undefined ? null : serverName));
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
          ? gt`This deployment needs approval in Project settings.`
          : gt`Deploy started.`,
    );
  };

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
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
                <Var>{summary.mapping.targetName}</Var>
                {deploymentMode(summary) !== "single" && (
                  <>
                    {" "}
                    ·{" "}
                    {summary.mapping.defaultEnvironment === "production"
                      ? gt`Production`
                      : gt`Preview`}
                  </>
                )}
                {state === null ? null : (
                  <>
                    {" · "}
                    <span className={STATE_TONE[state]}>{stateLabel(gt, state)}</span>
                  </>
                )}
              </p>
              {statusMessage ? <p className="text-foreground/80">{statusMessage}</p> : null}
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
            <>
              <p className="text-xs text-muted-foreground">
                <T>This project has no deploy target yet.</T>
              </p>
              {canDiscover ? (
                <DeployExistingTargets
                  environmentId={environmentId}
                  projectId={projectId}
                  overview={overview}
                />
              ) : null}
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {summary ? (
              <Button
                size="xs"
                disabled={busy || !canDeploy}
                onClick={() => void runStart(summary.mapping.accountId)}
              >
                <RocketIcon />
                {deploymentMode(summary) === "vercel-project" ? (
                  summary.mapping.defaultEnvironment === "production" ? (
                    gt`Deploy to production`
                  ) : (
                    gt`Create preview`
                  )
                ) : latest === null ? (
                  <T>Deploy</T>
                ) : (
                  <T>Deploy again</T>
                )}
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
              <Button
                size="xs"
                variant="outline"
                aria-pressed={showLog}
                onClick={() => {
                  if (showLog) {
                    setLogsOpen(false);
                    setHiddenFailureLog(latest.deploymentId);
                  } else {
                    setLogsOpen(true);
                  }
                }}
              >
                <T>Logs</T>
              </Button>
            ) : null}
            {showRollback ? (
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
                    result._tag === "Failure"
                      ? failureText(result, gt`The rollback did not start.`)
                      : targetsDeployment
                        ? gt`Rolled back to ${{ deployment: result.value.deploymentId }}.`
                        : gt`Rolled back to the previous deploy.`,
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
          {showLog && latest ? (
            <DeployLog
              key={latest.deploymentId}
              environmentId={environmentId}
              accountId={latest.accountId}
              deploymentId={latest.deploymentId}
            />
          ) : null}
          {summary === null && (serverAccount || dockerProvider) ? (
            <p className="text-xs text-muted-foreground">
              {serverAccount ? (
                <T>
                  Uploads the project to <Var>{serverName}</Var>, builds it there and gives it its
                  own HTTPS address. Uses the project's Dockerfile, or writes one for Next.js, Node,
                  Vite or a static folder. .env files, .git and node_modules stay on this machine.
                </T>
              ) : (
                <T>
                  Builds the project's Dockerfile, or writes one for Next.js, Node, Vite or a static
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
