import { useAtomValue } from "@effect/atom-react";
import {
  canDiscoverDeployTargets,
  deployAccountDisplayName,
  deployTargetFor,
  isDeployAccountReady,
} from "@t3tools/client-runtime/state/deploy";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DeployAccountSummary,
  DeployEnvironment,
  DeployEnvTarget,
  DeployMappingTarget,
  DeployOverview,
  DeployPendingApproval,
  DeployRecord,
  DeployTargetKind,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ExternalLinkIcon, KeyRoundIcon, RocketIcon } from "lucide-react";
import { type ComponentProps, useEffect, useEffectEvent, useRef, useState } from "react";

import { deployEnvironment } from "../../state/deploy";
import { useProjects, useProfileProjects } from "../../state/entities";
import { useDockerDeploySetup } from "../../hooks/useDockerDeploySetup";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { DeployLogViewer } from "./DeployLogViewer";
import { ProjectDomains } from "./ProjectDomains";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

import { DeployDestination, deploymentMode, deploymentModeFor } from "./DeployDestination";
import { DeployExistingTargets } from "./DeployExistingTargets";
import { DeployProviderSettings } from "./DeployProviderSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

/** A deploy the page should open on arrival, e.g. from a thread menu. */
interface DeployPreselection {
  readonly projectId?: ProjectId;
  readonly branch?: string;
  readonly threadId?: ThreadId;
}

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};

export function DeploySettingsPanel({ preselect }: { readonly preselect: DeployPreselection }) {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const connected =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.plugins === true;
  return (
    <SettingsPageContainer>
      {connected ? (
        <EnvironmentDeploy
          key={JSON.stringify([
            environment.environmentId,
            preselect.projectId,
            preselect.branch,
            preselect.threadId,
          ])}
          environmentId={environment.environmentId}
          environmentLabel={environment.label ?? environment.environmentId}
          preselect={preselect}
        />
      ) : (
        <SettingsSection title={gt`Deploy`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment running this version to deploy from it.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentDeploy({
  environmentId,
  environmentLabel,
  preselect,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly preselect: DeployPreselection;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(deployEnvironment.overview({ environmentId, input: {} }));
  const refreshCachedApprovals = useEffectEvent(() => {
    if (query.data && !query.isPending) query.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An agent may have queued a request since the overview was cached by the palette.
  useEffect(() => {
    refreshCachedApprovals();
  }, []);
  const [closed, setClosed] = useState(false);
  const allProjects = useProfileProjects(useProjects()).filter(
    (p) => p.environmentId === environmentId && !p.archivedAt,
  );
  const { search } = useSettingsScope();
  const project = allProjects.find(
    (p) => p.id === preselect.projectId && (!p.isScratch || preselect.threadId !== undefined),
  );
  const overview = query.data;
  if (overview === null) {
    return (
      <SettingsSection title={gt`Deploy`}>
        <p
          className="px-4 py-3 text-sm text-muted-foreground"
          role={query.error ? "alert" : "status"}
        >
          {query.error ?? gt`Loading…`}
        </p>
      </SettingsSection>
    );
  }
  return (
    <>
      <DeployApprovals environmentId={environmentId} overview={overview} projects={allProjects} />
      <DeployProviderSettings
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        overview={overview}
      />
      {allProjects.some((p) => !p.isScratch) &&
      overview.accounts.length > 0 &&
      (!project || closed) ? (
        <p className="px-4 text-xs text-muted-foreground">
          <T>
            Choose the target app and default environment for each project in{" "}
            <Link
              to="/settings/projects"
              search={{ ...search, machine: environmentId }}
              className="text-foreground underline underline-offset-2"
            >
              Project settings
            </Link>
            .
          </T>
        </p>
      ) : null}
      {allProjects
        .filter((p) => p.isScratch)
        .map((p) => (
          <ProjectDeploySettings
            key={p.id}
            environmentId={environmentId}
            projectId={p.id}
            projectTitle={p.title}
            scratch
          />
        ))}
      {project && !closed ? (
        <DeployDialog
          environmentId={environmentId}
          projectId={project.id}
          projectTitle={project.title}
          scratch={project.isScratch === true}
          overview={overview}
          {...(preselect.branch === undefined ? {} : { branch: preselect.branch })}
          {...(preselect.threadId === undefined ? {} : { threadId: preselect.threadId })}
          onClose={() => setClosed(true)}
        />
      ) : null}
    </>
  );
}

export function ProjectDeploySettings({
  environmentId,
  projectId,
  projectTitle,
  scratch = false,
}: {
  readonly scratch?: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(deployEnvironment.overview({ environmentId, input: {} }));
  const [dialog, setDialog] = useState<"deploy" | "env" | null>(null);
  const overview = query.data;
  if (overview === null)
    return scratch ? null : (
      <SettingsSection title={gt`Deploy`}>
        <p
          className="px-4 py-3 text-sm text-muted-foreground"
          role={query.error ? "alert" : "status"}
        >
          {query.error ?? gt`Loading…`}
        </p>
      </SettingsSection>
    );

  const deployments = overview.deployments.filter(
    (deployment) => deployment.projectId === projectId,
  );
  const mappedAccount = overview.accounts.find(
    (account) => account.id === overview.mappings[projectId]?.accountId,
  );
  // Docker and p0server apps take their variables elsewhere, so they have no editor here.
  const operations = overview.providers.find(
    (provider) => provider.pluginId === mappedAccount?.pluginId,
  )?.supportedOperations;
  const canEditEnv = operations === undefined || operations.includes("set-env");

  return (
    <>
      {!scratch && (
        <SettingsSection title={gt`Deploy`}>
          <ProjectRow
            title={gt`Linked app`}
            projectTitle={projectTitle}
            environmentId={environmentId}
            projectId={projectId}
            overview={overview}
            onDeploy={() => setDialog("deploy")}
            {...(canEditEnv ? { onEditEnv: () => setDialog("env") } : {})}
          />
        </SettingsSection>
      )}
      {!scratch && (
        <DeployApprovals
          environmentId={environmentId}
          overview={overview}
          projects={[{ id: projectId, title: projectTitle }]}
        />
      )}
      {deployments.length > 0 ? (
        <SettingsSection title={gt`Deployments`}>
          {deployments.map((deployment) => (
            <DeploymentRow
              key={JSON.stringify([deployment.accountId, deployment.deploymentId])}
              environmentId={environmentId}
              deployment={deployment}
              scratch={scratch}
              showThreadDomains={
                scratch &&
                deployment.pluginId === "p0server" &&
                deployment.threadId !== null &&
                deployment.targetName !== "scratch" &&
                mappedAccount?.id === deployment.accountId
              }
              supportsRollback={
                (!scratch ||
                  (deployment.threadId !== null &&
                    deployment.targetName !== "scratch" &&
                    mappedAccount?.id === deployment.accountId)) &&
                (overview.providers
                  .find((provider) => provider.pluginId === deployment.pluginId)
                  ?.supportedOperations?.includes("rollback") ??
                  !["claude-artifacts", "chatgpt-sites"].includes(deployment.pluginId))
              }
              projectTitle={scratch ? deployment.targetName : projectTitle}
              accountName={deployAccountName(overview, deployment.accountId)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {dialog === "deploy" ? (
        <DeployDialog
          environmentId={environmentId}
          projectId={projectId}
          projectTitle={projectTitle}
          overview={overview}
          onClose={() => setDialog(null)}
        />
      ) : dialog === "env" ? (
        <SetEnvDialog
          environmentId={environmentId}
          projectId={projectId}
          projectTitle={projectTitle}
          overview={overview}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

function ScratchDeploySetup({
  environmentId,
  projectId,
  overview,
  threadId,
  onClose,
}: ComponentProps<typeof DeployRunDialog>) {
  const setup = useDockerDeploySetup();
  const canMap = useAtomValue(deployEnvironment.mapProject.permissionAtom(environmentId));
  const canDeploy = useAtomValue(deployEnvironment.start.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const accounts = overview.accounts.filter(
    (a) =>
      (a.pluginId === "docker" || a.pluginId === "p0server") &&
      isDeployAccountReady(a, overview.providers.find((p) => p.pluginId === a.pluginId) ?? null),
  );
  if (!threadId || !accounts.length)
    return (
      <T>
        Link or enable an account in{" "}
        <Link to="/settings/deploy" search={{ environmentId }} className="underline">
          Deploy settings
        </Link>
        .
      </T>
    );
  return (
    <div className="space-y-2">
      {accounts.map((account) => (
        <Button
          key={account.id}
          disabled={busy || !canMap || !canDeploy}
          onClick={async () => {
            setBusy(true);
            const result = await setup({
              environmentId,
              projectId,
              projectTitle: threadId,
              threadId,
              overview,
              serverAccountId: account.id,
            });
            setBusy(false);
            if (result._tag === "failed") setFailure(result.message);
            else onClose();
          }}
        >
          <T>Deploy</T> · {deployAccountDisplayName(account)}
        </Button>
      ))}
      {failure ? <p role="alert">{failure}</p> : null}
    </div>
  );
}

function DeployDialog(props: ComponentProps<typeof DeployRunDialog>) {
  const gt = useGT();
  const target = deployTargetFor(props.overview, props.projectId);
  if (target !== null && isDeployAccountReady(target.account, target.provider)) {
    return <DeployRunDialog {...props} />;
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Deploy ${{ project: props.projectTitle }}`}</DialogTitle>
          <DialogDescription>{gt`Choose a deploy target for this project.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {props.scratch ? (
            <ScratchDeploySetup {...props} />
          ) : (
            <ProjectRow
              title={gt`Linked app`}
              projectTitle={props.projectTitle}
              environmentId={props.environmentId}
              projectId={props.projectId}
              overview={props.overview}
            />
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
function ProjectRow({
  environmentId,
  projectId,
  title,
  projectTitle,
  overview,
  onDeploy,
  onEditEnv,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  /** Used for the Docker app name when the project has no target yet. */
  readonly projectTitle?: string;
  readonly overview: DeployOverview;
  readonly onDeploy?: () => void;
  readonly onEditEnv?: () => void;
}) {
  const gt = useGT();
  const { search } = useSettingsScope();
  const canMap = useAtomValue(deployEnvironment.mapProject.permissionAtom(environmentId));
  const canDeploy = useAtomValue(deployEnvironment.start.permissionAtom(environmentId));
  const mapProject = useAtomCommand(deployEnvironment.mapProject);
  const setupDocker = useDockerDeploySetup();
  const [dockerBusy, setDockerBusy] = useState(false);
  const [dockerNote, setDockerNote] = useState<string | null>(null);
  const target = deployTargetFor(overview, projectId);
  const dockerProvider = overview.providers.find(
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
  const readyAccounts = overview.accounts.filter((account) => {
    const provider =
      overview.providers.find((candidate) => candidate.pluginId === account.pluginId) ?? null;
    return isDeployAccountReady(account, provider);
  });
  const targetReady = target !== null && isDeployAccountReady(target.account, target.provider);
  const value = target
    ? JSON.stringify([
        target.mapping.accountId,
        target.mapping.targetKind,
        target.mapping.targetId,
        target.mapping.targetName,
      ])
    : "";

  return (
    <SettingsRow
      title={title}
      description={
        <>
          {target ? (
            <>
              {target.providerLabel} · {target.accountName}
            </>
          ) : readyAccounts.length > 0 ? (
            <>
              <T>Choose an app to link. This won’t deploy anything.</T>
              {canDiscoverDeployTargets(overview) ? (
                <span className="mt-1 block">
                  <DeployExistingTargets
                    environmentId={environmentId}
                    projectId={projectId}
                    overview={overview}
                  />
                </span>
              ) : null}
            </>
          ) : (
            <T>
              Link or enable an account in{" "}
              <Link
                to="/settings/deploy"
                search={{ ...search, machine: environmentId, environmentId }}
                className="underline"
              >
                Deploy settings
              </Link>
              .
            </T>
          )}
          {dockerNote ? <span className="mt-1 block">{dockerNote}</span> : null}
        </>
      }
      control={
        <div className="flex w-full flex-wrap items-center gap-2 @min-[32rem]/settings-row:w-auto">
          {target === null && dockerProvider !== undefined ? (
            <Button
              size="xs"
              disabled={dockerBusy || !canDeploy || !canMap}
              onClick={async () => {
                setDockerBusy(true);
                setDockerNote(null);
                const result = await setupDocker({
                  environmentId,
                  projectId,
                  projectTitle: projectTitle ?? title,
                  overview,
                });
                setDockerBusy(false);
                setDockerNote(
                  result._tag === "failed"
                    ? result.message
                    : result._tag === "approval-required"
                      ? gt`Waiting for approval in Project settings.`
                      : gt`Deploy started.`,
                );
              }}
            >
              <RocketIcon />
              <T>Deploy with Docker</T>
            </Button>
          ) : null}
          <Select
            value={value}
            disabled={!canMap || (readyAccounts.length === 0 && !target)}
            onValueChange={(next) => {
              if (typeof next !== "string" || next === value) return;
              const mapping =
                next === ""
                  ? null
                  : ((): DeployMappingTarget => {
                      const [accountId, targetKind, targetId, targetName] = JSON.parse(next) as [
                        string,
                        DeployTargetKind,
                        string,
                        string,
                      ];
                      return {
                        accountId,
                        targetKind,
                        targetId,
                        targetName,
                        defaultEnvironment:
                          deploymentModeFor(
                            readyAccounts.find((a) => a.id === accountId)?.pluginId,
                            targetKind,
                            targetId,
                          ) === "single"
                            ? "production"
                            : "preview",
                        ...(target?.mapping.directory === undefined
                          ? {}
                          : { directory: target.mapping.directory }),
                      };
                    })();
              void mapProject({ environmentId, input: { projectId, mapping } });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full max-w-full @min-[32rem]/settings-row:w-56"
              aria-label={gt`Deploy target`}
            >
              <SelectValue>{target ? target.mapping.targetName : gt`Choose target`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">{gt`No target`}</SelectItem>
              {readyAccounts.map((account) => {
                const provider =
                  overview.providers.find((candidate) => candidate.pluginId === account.pluginId) ??
                  null;
                return (
                  <AccountProjectItems
                    key={account.id}
                    environmentId={environmentId}
                    account={account}
                    providerLabel={provider?.label ?? account.pluginId}
                  />
                );
              })}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {target ? (
        <div className="@container space-y-3 pb-2 pt-3">
          {targetReady ? (
            <ProjectDomains environmentId={environmentId} projectId={projectId} />
          ) : null}
          <DeployDestination
            target={target}
            value={target.mapping.defaultEnvironment}
            saveDefault
            disabled={!canMap || !targetReady}
            onChange={(defaultEnvironment) => {
              const { projectId: mappedProjectId, ...mapping } = target.mapping;
              void mapProject({
                environmentId,
                input: { projectId: mappedProjectId, mapping: { ...mapping, defaultEnvironment } },
              });
            }}
          />
          {onDeploy && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
              {onEditEnv && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canDeploy || !targetReady}
                  onClick={onEditEnv}
                >
                  <KeyRoundIcon />
                  <T>Env vars</T>
                </Button>
              )}
              <Button size="sm" disabled={!canDeploy || !targetReady} onClick={onDeploy}>
                <RocketIcon />
                <T>Deploy</T>
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function AccountProjectItems({
  environmentId,
  account,
  providerLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: DeployAccountSummary;
  readonly providerLabel: string;
}) {
  const query = useEnvironmentQuery(
    deployEnvironment.providerProjects({ environmentId, input: { accountId: account.id } }),
  );
  const accountName = deployAccountDisplayName(account);
  return (query.data ?? []).map((project) => (
    <SelectItem
      key={`${account.id}:${project.kind}:${project.id}`}
      value={JSON.stringify([account.id, project.kind, project.id, project.name])}
    >
      {project.name}
      <span className="text-muted-foreground">
        {" "}
        · {providerLabel} ({accountName})
      </span>
    </SelectItem>
  ));
}

function deployAccountName(overview: DeployOverview, id: string) {
  const account = overview.accounts.find((account) => account.id === id);
  return account ? deployAccountDisplayName(account) : id;
}

function DeployApprovals({
  environmentId,
  overview,
  projects,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: DeployOverview;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
}) {
  const gt = useGT();
  const pending = overview.approvals.flatMap((approval) => {
    const owner = projects.find((p) => p.id === approval.projectId);
    return owner ? [{ approval, projectTitle: owner.title }] : [];
  });
  if (pending.length === 0) return null;
  return (
    <SettingsSection title={gt`Waiting for approval`}>
      {pending.map(({ approval, projectTitle }) => (
        <ApprovalRow
          key={approval.id}
          environmentId={environmentId}
          approval={approval}
          projectTitle={projectTitle}
          accountName={deployAccountName(overview, approval.accountId)}
        />
      ))}
    </SettingsSection>
  );
}

function ApprovalRow({
  environmentId,
  approval,
  projectTitle,
  accountName,
}: {
  readonly environmentId: EnvironmentId;
  readonly approval: DeployPendingApproval;
  readonly projectTitle: string;
  readonly accountName: string;
}) {
  const gt = useGT();
  const canDecide = useAtomValue(deployEnvironment.decideApproval.permissionAtom(environmentId));
  const decide = useAtomCommand(deployEnvironment.decideApproval);
  const [busy, setBusy] = useState(false);
  const answer = async (approve: boolean) => {
    setBusy(true);
    const result = await decide({ environmentId, input: { approvalId: approval.id, approve } });
    setBusy(false);
    if (
      result._tag === "Success" &&
      result.value !== null &&
      result.value !== undefined &&
      "requestedAt" in result.value
    ) {
      toastManager.add({
        type: "warning",
        title: gt`The deploy config changed`,
        description: gt`Review the updated request before approving.`,
      });
    }
  };
  return (
    <SettingsRow
      title={projectTitle}
      description={
        <>
          {approval.operation === "add-storage" ? (
            <T>
              Preserve the folder below on <Var>{approval.targetName}</Var> via{" "}
              <Var>{accountName}</Var>. The app restarts. Other unmounted files may be lost.
            </T>
          ) : approval.operation === "rollback" ? (
            <T>
              A thread without Full access asked to roll back <Var>{projectTitle}</Var> on{" "}
              <Var>{approval.targetName}</Var> via <Var>{accountName}</Var>.
            </T>
          ) : (
            <T>
              A thread without Full access asked to deploy to <Var>{approval.targetName}</Var> via{" "}
              <Var>{accountName}</Var> (<Var>{approval.environment}</Var>).
            </T>
          )}
          {approval.directory ? (
            <span className="block wrap-anywhere font-mono text-xs">{approval.directory}</span>
          ) : null}
          {approval.details?.map((line) => (
            <span key={line} className="block font-mono text-xs text-warning-foreground">
              {line}
            </span>
          ))}
        </>
      }
      control={
        <div className="flex gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!canDecide || busy}
            onClick={() => void answer(false)}
          >
            <T>Decline</T>
          </Button>
          <Button size="xs" disabled={!canDecide || busy} onClick={() => void answer(true)}>
            {approval.operation === "add-storage" ? (
              <T>Approve and restart</T>
            ) : approval.operation === "rollback" ? (
              <T>Approve and roll back</T>
            ) : (
              <T>Approve and deploy</T>
            )}
          </Button>
        </div>
      }
    />
  );
}

function DeploymentRow({
  environmentId,
  deployment,
  projectTitle,
  accountName,
  supportsRollback,
  scratch,
  showThreadDomains,
}: {
  readonly scratch: boolean;
  readonly showThreadDomains: boolean;
  readonly environmentId: EnvironmentId;
  readonly deployment: DeployRecord;
  readonly projectTitle: string;
  readonly accountName: string;
  readonly supportsRollback: boolean;
}) {
  const gt = useGT();
  const status = useEnvironmentQuery(
    deployEnvironment.deploymentStatus({
      environmentId,
      input: { accountId: deployment.accountId, deploymentId: deployment.deploymentId },
    }),
  );
  const canRollback = useAtomValue(deployEnvironment.rollback.permissionAtom(environmentId));
  const rollback = useAtomCommand(deployEnvironment.rollback);
  const logsTrigger = useRef<HTMLButtonElement>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [domainsOpen, setDomainsOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const state = status.data?.state ?? deployment.state;
  const url = status.data?.url ?? deployment.url;
  // Docker and p0server keep only the previous image, so they cannot restore a chosen deployment.
  const targetsDeployment = !["docker", "p0server"].includes(deployment.pluginId);
  // Progress or the reason it failed, written by the provider in English.
  const statusMessage =
    state === "ready" && deployment.pluginId !== "p0server" ? null : (status.data?.message ?? null);

  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {projectTitle}
          <DeploymentStateBadge state={state} />
        </span>
      }
      description={
        <>
          <span className="font-mono text-xs">
            {accountName} · {deployment.environment}
            {deployment.branch ? ` · ${deployment.branch}` : ""} · {deployment.deploymentId}
          </span>
          {url ? (
            <a
              className="ms-2 inline-flex items-center gap-1 underline"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              {url}
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
          {statusMessage ? <span className="block">{statusMessage}</span> : null}
          {note ? <span className="block">{note}</span> : null}
          {logsOpen ? (
            <Dialog open onOpenChange={setLogsOpen}>
              <DeployLogViewer
                environmentId={environmentId}
                deployment={deployment}
                accountName={accountName}
                triggerRef={logsTrigger}
              />
            </Dialog>
          ) : null}
        </>
      }
      control={
        <div className="flex gap-2">
          {showThreadDomains ? (
            <Button
              size="xs"
              variant="outline"
              aria-expanded={domainsOpen}
              onClick={() => setDomainsOpen((open) => !open)}
            >
              <T>Domains</T>
            </Button>
          ) : null}
          <Button
            ref={logsTrigger}
            aria-haspopup="dialog"
            size="xs"
            variant="outline"
            onClick={() => setLogsOpen(true)}
          >
            <T>Logs</T>
          </Button>
          {supportsRollback ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canRollback || state !== "ready"}
              onClick={async () => {
                const result = await rollback({
                  environmentId,
                  input: {
                    projectId: deployment.projectId,
                    ...(scratch && deployment.threadId ? { threadId: deployment.threadId } : {}),
                    ...(targetsDeployment ? { deploymentId: deployment.deploymentId } : {}),
                  },
                });
                setNote(
                  result._tag === "Failure"
                    ? failureText(result, gt`The request failed.`)
                    : targetsDeployment
                      ? gt`Rolled back to ${{ deployment: result.value.deploymentId }}.`
                      : gt`Rolled back to the previous deploy.`,
                );
              }}
            >
              {targetsDeployment ? <T>Roll back to this</T> : <T>Roll back</T>}
            </Button>
          ) : null}
        </div>
      }
    >
      {showThreadDomains && domainsOpen && deployment.threadId ? (
        <ProjectDomains
          environmentId={environmentId}
          projectId={deployment.projectId}
          threadId={deployment.threadId}
        />
      ) : null}
    </SettingsRow>
  );
}

function DeploymentStateBadge({ state }: { readonly state: DeployRecord["state"] }) {
  const gt = useGT();
  switch (state) {
    case "queued":
      return <Badge variant="outline">{gt`Queued`}</Badge>;
    case "building":
      return <Badge variant="info">{gt`Building`}</Badge>;
    case "ready":
      return <Badge variant="success">{gt({ context: "deployment state" })`Ready`}</Badge>;
    case "error":
      return <Badge variant="error">{gt({ context: "deployment state" })`Failed`}</Badge>;
    case "canceled":
      return <Badge variant="outline">{gt`Canceled`}</Badge>;
  }
}

function DeployRunDialog({
  environmentId,
  projectId,
  projectTitle,
  overview,
  scratch = false,
  branch: initialBranch,
  threadId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly overview: DeployOverview;
  readonly scratch?: boolean;
  readonly branch?: string;
  readonly threadId?: ThreadId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const start = useAtomCommand(deployEnvironment.start);
  const decide = useAtomCommand(deployEnvironment.decideApproval);
  const canDeploy = useAtomValue(deployEnvironment.start.permissionAtom(environmentId));
  const target = deployTargetFor(overview, projectId);
  const targetReady = target !== null && isDeployAccountReady(target.account, target.provider);
  const [environment, setEnvironment] = useState<DeployEnvironment>(
    target?.mapping.defaultEnvironment ?? "preview",
  );
  const [branch, setBranch] = useState(initialBranch ?? "");
  const sourceKinds = target?.provider?.supportedSourceKinds ?? ["git", "local-build"];
  const [sourceKind, setSourceKind] = useState<"git" | "local-build">(
    sourceKinds.includes("git") ? "git" : "local-build",
  );
  const [directory, setDirectory] = useState(target?.mapping.directory ?? "");
  const [allowOutsideProject, setAllowOutsideProject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [approval, setApproval] = useState<DeployPendingApproval | null>(null);

  const deploy = async () => {
    if (target === null) return;
    setBusy(true);
    setFailure(null);
    const trimmedBranch = branch.trim();
    // Omitting the directory would reuse the mapped folder even after the user cleared it.
    const localDirectory = directory.trim() || ".";
    const result = await start({
      environmentId,
      input: {
        projectId,
        accountId: target.mapping.accountId,
        environment,
        sourceKind,
        ...(sourceKind === "git" && trimmedBranch.length > 0 ? { branch: trimmedBranch } : {}),
        ...(sourceKind === "local-build" ? { directory: localDirectory } : {}),
        ...(sourceKind === "local-build" && allowOutsideProject
          ? { allowOutsideProject: true }
          : {}),
        ...(threadId === undefined ? {} : { sourceThreadId: threadId }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(failureText(result, gt`The request failed.`));
      return;
    }
    if (result.value._tag === "approval-required") {
      setApproval(result.value.approval);
      return;
    }
    onClose();
  };

  const answer = async (approve: boolean) => {
    if (approval === null) return;
    setBusy(true);
    const result = await decide({ environmentId, input: { approvalId: approval.id, approve } });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(failureText(result, gt`The request failed.`));
      return;
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Deploy <Var>{projectTitle}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            {scratch ? (
              target?.accountName
            ) : target ? (
              <T>
                To <Var>{target.mapping.targetName}</Var> via <Var>{target.accountName}</Var> on{" "}
                <Var>{target.providerLabel}</Var>.
              </T>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="@container space-y-3">
            {approval ? (
              <p className="text-sm">
                <T>
                  This thread does not have Full access, so the deploy waits for your approval. It
                  will deploy <Var>{approval.branch ?? ""}</Var> to{" "}
                  <Var>
                    {target && deploymentMode(target) === "single"
                      ? approval.targetName
                      : approval.environment}
                  </Var>
                  .
                </T>
              </p>
            ) : (
              <>
                {target && (
                  <DeployDestination
                    target={target}
                    value={environment}
                    onChange={setEnvironment}
                    disabled={busy}
                  />
                )}
                <label className="flex items-center justify-between gap-3 text-sm">
                  <T>Source</T>
                  <Select
                    value={sourceKind}
                    onValueChange={(next) => {
                      if (next === "git" || next === "local-build") setSourceKind(next);
                    }}
                  >
                    <SelectTrigger size="sm" className="w-40">
                      <SelectValue>
                        {sourceKind === "git" ? gt`Git branch` : gt`Local build`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {sourceKinds.includes("git") ? (
                        <SelectItem value="git">{gt`Git branch`}</SelectItem>
                      ) : null}
                      {sourceKinds.includes("local-build") ? (
                        <SelectItem value="local-build">{gt`Local build`}</SelectItem>
                      ) : null}
                    </SelectPopup>
                  </Select>
                </label>
                {sourceKind === "git" ? (
                  <label className="flex items-center justify-between gap-3 text-sm">
                    <T>Branch</T>
                    <Input
                      size="sm"
                      className="w-40"
                      value={branch}
                      placeholder={gt`Default branch`}
                      onChange={(event) => setBranch(event.target.value)}
                    />
                  </label>
                ) : null}
                {sourceKind === "local-build" ? (
                  <>
                    <label className="flex items-center justify-between gap-3 text-sm">
                      <T>Folder</T>
                      <Input
                        size="sm"
                        className="w-40"
                        value={directory}
                        placeholder={gt`Project root`}
                        onChange={(event) => setDirectory(event.target.value)}
                      />
                    </label>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={allowOutsideProject}
                        onCheckedChange={(checked) => setAllowOutsideProject(checked === true)}
                      />
                      <T>Allow folder outside this project</T>
                    </label>
                  </>
                ) : null}
              </>
            )}
            {failure ? (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {approval ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => void answer(false)}>
                <T>Decline</T>
              </Button>
              <Button disabled={busy || !canDeploy} onClick={() => void answer(true)}>
                <T>Approve and deploy</T>
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button disabled={busy || !canDeploy || !targetReady} onClick={() => void deploy()}>
                <RocketIcon />
                {target && deploymentMode(target) === "vercel-project"
                  ? environment === "preview"
                    ? gt`Create preview`
                    : gt`Deploy to production`
                  : gt`Deploy`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Parses `KEY=VALUE` lines into a variable map; ignores blank lines and `#` comments. */
export function parseEnvLines(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key.length > 0) vars[key] = line.slice(eq + 1);
  }
  return vars;
}

function SetEnvDialog({
  environmentId,
  projectId,
  projectTitle,
  overview,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly overview: DeployOverview;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const setEnv = useAtomCommand(deployEnvironment.setEnv);
  const canSet = useAtomValue(deployEnvironment.setEnv.permissionAtom(environmentId));
  const target = deployTargetFor(overview, projectId);
  const [environment, setEnvironment] = useState<DeployEnvTarget>(
    target?.mapping.defaultEnvironment ?? "preview",
  );
  const [varsText, setVarsText] = useState("");
  const [removeText, setRemoveText] = useState("");
  const [secret, setSecret] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setFailure(null);
    const vars = parseEnvLines(varsText);
    const remove = removeText
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const result = await setEnv({
      environmentId,
      input: {
        projectId,
        environment,
        vars,
        secret,
        ...(remove.length > 0 ? { remove } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(failureText(result, gt`The request failed.`));
      return;
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Environment variables for <Var>{projectTitle}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            {target ? (
              <T>
                Sets or removes variables on <Var>{target.mapping.targetName}</Var> via{" "}
                <Var>{target.accountName}</Var>.
              </T>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <label className="flex items-center justify-between gap-3 text-sm">
              <T>Environment</T>
              <Select
                value={environment}
                onValueChange={(next) => {
                  if (next === "production" || next === "preview" || next === "development") {
                    setEnvironment(next);
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-40">
                  <SelectValue>
                    {environment === "production"
                      ? gt`Production`
                      : environment === "development"
                        ? gt`Development`
                        : gt`Preview`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="production">{gt`Production`}</SelectItem>
                  <SelectItem value="preview">{gt`Preview`}</SelectItem>
                  <SelectItem value="development">{gt`Development`}</SelectItem>
                </SelectPopup>
              </Select>
            </label>
            <label className="block space-y-1 text-sm">
              <span>
                <T>Set variables (KEY=value, one per line)</T>
              </span>
              <Textarea
                rows={4}
                value={varsText}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- KEY=value syntax example
                placeholder="API_URL=https://api.example.com"
                onChange={(event) => setVarsText(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={secret}
                onCheckedChange={(checked) => setSecret(checked === true)}
              />
              <T>Store as secrets</T>
            </label>
            <label className="block space-y-1 text-sm">
              <span>
                <T>Remove variable names (optional)</T>
              </span>
              <Input
                size="sm"
                value={removeText}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- env var key example
                placeholder="OLD_KEY, LEGACY_TOKEN"
                onChange={(event) => setRemoveText(event.target.value)}
              />
            </label>
            {failure ? (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy || !canSet || target === null} onClick={() => void save()}>
            <T>Save variables</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
