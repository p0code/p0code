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
import { useRef, useState } from "react";

import {
  DeployLogViewer,
  FailureExcerpt,
  type LogSelection,
  stateLabel,
} from "../settings/DeployLogViewer";
import { ProjectDomains } from "../settings/ProjectDomains";
import { linkedServerAccount, useDockerDeploySetup } from "../../hooks/useDockerDeploySetup";
import { deployEnvironment, useDeployOverview } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "~/lib/utils";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { deploymentMode } from "../settings/DeployDestination";
import { DeployExistingTargets } from "../settings/DeployExistingTargets";
import { Button } from "../ui/button";
import { Dialog, DialogPanel, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

const STATE_TONE: Record<DeploymentState, string> = {
  queued: "text-muted-foreground",
  building: "text-info",
  ready: "text-success",
  error: "text-destructive",
  canceled: "text-muted-foreground",
};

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
  const canLink = useAtomValue(deployEnvironment.linkExisting.permissionAtom(environmentId));
  const canRollback = useAtomValue(deployEnvironment.rollback.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<LogSelection | "domains" | null>(null);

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
  const canDiscover = summary === null && canLink && canDiscoverDeployTargets(overview);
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

  const popover = (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger
        render={
          <ThreadDetailsControl
            part="row"
            variant="ghost"
            ref={triggerRef}
            type="button"
            data-testid="thread-deploy-button"
            aria-label={
              state === null
                ? gt`Deploy this project`
                : gt`Deployment: ${{ state: stateLabel(gt, state) }}`
            }
          />
        }
      >
        <RocketIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          <T>Deploy</T>
        </span>
        {state ? (
          <span className={cn("ms-auto truncate text-xs", STATE_TONE[state])}>
            {stateLabel(gt, state)}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        width="md"
        side="left"
        align="start"
        hidden={panel !== null}
        finalFocus={panel === null}
      >
        <div className="space-y-3 wrap-anywhere">
          <PopoverTitle>
            <T>
              Deploy <Var>{projectTitle}</Var>
            </T>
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
              {popoverOpen && canDiscover ? (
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
            {latest && summary ? (
              <Button
                size="xs"
                variant="outline"
                aria-haspopup="dialog"
                onClick={() => {
                  setPopoverOpen(false);
                  setPanel({ deployment: latest, accountName: summary.accountName });
                }}
              >
                <T>Logs</T>
              </Button>
            ) : null}
            {summary?.account?.pluginId === "p0server" ? (
              <Button
                size="xs"
                variant="outline"
                aria-haspopup="dialog"
                onClick={() => {
                  setPopoverOpen(false);
                  setPanel("domains");
                }}
              >
                <T>Domains</T>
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
          {popoverOpen && state === "error" && latest ? (
            <FailureExcerpt environmentId={environmentId} deployment={latest} />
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

  return (
    <>
      {popover}
      {panel ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPanel(null);
          }}
        >
          {panel === "domains" ? (
            <DialogPopup finalFocus={triggerRef}>
              <DialogHeader>
                <DialogTitle>
                  <T>Domains</T> · {projectTitle}
                </DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <ProjectDomains
                  environmentId={environmentId}
                  projectId={projectId}
                  threadId={threadId}
                  showEmpty
                />
              </DialogPanel>
            </DialogPopup>
          ) : (
            <DeployLogViewer {...panel} environmentId={environmentId} triggerRef={triggerRef} />
          )}
        </Dialog>
      ) : null}
    </>
  );
}
