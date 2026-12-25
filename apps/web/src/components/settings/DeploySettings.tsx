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
import { type ComponentProps, useState } from "react";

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
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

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

const targetKindLabel = (gt: ReturnType<typeof useGT>, kind: DeployTargetKind): string => {
  switch (kind) {
    case "pages":
      return gt({ context: "deploy target kind" })`Pages`;
    case "worker":
      return gt({ context: "deploy target kind" })`Worker`;
    case "vercel-project":
      return gt({ context: "deploy target kind" })`Project`;
    case "docker-app":
      return gt({ context: "deploy target kind" })`App`;
  }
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
  const [closed, setClosed] = useState(false);
  const allProjects = useProfileProjects(useProjects()).filter(
    (p) => p.environmentId === environmentId && !p.archivedAt,
  );
  const projects = allProjects.filter((p) => !p.isScratch);
  const [chosen, setChosen] = useState<string | null>(preselect.projectId ?? null);
  const selected = projects.find((p) => p.id === chosen);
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
      {projects.length > 0 && overview.accounts.length > 0 && (!project || closed) ? (
        <SettingsSection title={gt`Project deployment`}>
          <SettingsRow
            title={gt`Project`}
            description={gt`Choose a project to link an existing app or manage its deployment.`}
            control={
              <Select value={selected?.id ?? ""} onValueChange={(id) => setChosen(id)}>
                <SelectTrigger size="sm" className="w-52" aria-label={gt`Choose project`}>
                  <SelectValue>{selected?.title ?? gt`Choose project`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          {selected && (
            <ProjectRow
              key={selected.id}
              title={gt`Target`}
              projectTitle={selected.title}
              environmentId={environmentId}
              projectId={selected.id}
              overview={overview}
            />
          )}
        </SettingsSection>
      ) : null}
      <DeployProviderSettings
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        overview={overview}
      />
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
  if (overview === null) return null;

  const approvals = overview.approvals.filter((approval) => approval.projectId === projectId);
  const deployments = overview.deployments.filter(
    (deployment) => deployment.projectId === projectId,
  );
  const accountName = (id: string) => {
    const account = overview.accounts.find((account) => account.id === id);
    return account ? deployAccountDisplayName(account) : id;
  };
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
            title={gt`Target`}
            projectTitle={projectTitle}
            environmentId={environmentId}
            projectId={projectId}
            overview={overview}
            onDeploy={() => setDialog("deploy")}
            {...(canEditEnv ? { onEditEnv: () => setDialog("env") } : {})}
          />
        </SettingsSection>
      )}
      {approvals.length > 0 ? (
        <SettingsSection title={gt`Waiting for approval`}>
          {approvals.map((approval) => (
            <ApprovalRow
              key={approval.id}
              environmentId={environmentId}
              approval={approval}
              projectTitle={projectTitle}
              accountName={accountName(approval.accountId)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {deployments.length > 0 ? (
        <SettingsSection title={gt`Deployments`}>
          {deployments.map((deployment) => (
            <DeploymentRow
              key={JSON.stringify([deployment.accountId, deployment.deploymentId])}
              environmentId={environmentId}
              deployment={deployment}
              scratch={scratch}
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
              accountName={accountName(deployment.accountId)}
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
              title={gt`Target`}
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
              <T>
                Deploys to <Var>{target.mapping.targetName}</Var> (
                <Var>{targetKindLabel(gt, target.mapping.targetKind)}</Var>) via{" "}
                <Var>{target.accountName}</Var> on <Var>{target.providerLabel}</Var>
              </T>
              {targetReady ? (
                <ProjectDomains environmentId={environmentId} projectId={projectId} />
              ) : null}
            </>
          ) : readyAccounts.length > 0 ? (
            <>
              <T>Not mapped to a deploy target.</T>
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
              <Link to="/settings/deploy" search={{ environmentId }} className="underline">
                Deploy settings
              </Link>
              .
            </T>
          )}
          {dockerNote ? <span className="mt-1 block">{dockerNote}</span> : null}
        </>
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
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
                      ? gt`Waiting for approval in Deploy settings.`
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
              if (typeof next !== "string") return;
              const mapping =
                next === ""
                  ? null
                  : (() => {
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
                        defaultEnvironment: target?.mapping.defaultEnvironment ?? "preview",
                        ...(target?.mapping.directory === undefined
                          ? {}
                          : { directory: target.mapping.directory }),
                      };
                    })();
              void mapProject({ environmentId, input: { projectId, mapping } });
            }}
          >
            <SelectTrigger size="sm" className="w-52" aria-label={gt`Deploy target`}>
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
          {target ? (
            <>
              <Select
                value={target.mapping.defaultEnvironment}
                disabled={!canMap || !targetReady}
                onValueChange={(next) => {
                  if (next !== "preview" && next !== "production") return;
                  void mapProject({
                    environmentId,
                    input: {
                      projectId,
                      mapping: {
                        accountId: target.mapping.accountId,
                        targetKind: target.mapping.targetKind,
                        targetId: target.mapping.targetId,
                        targetName: target.mapping.targetName,
                        defaultEnvironment: next,
                        ...(target.mapping.directory === undefined
                          ? {}
                          : { directory: target.mapping.directory }),
                      },
                    },
                  });
                }}
              >
                <SelectTrigger size="sm" className="w-28" aria-label={gt`Default environment`}>
                  <SelectValue>
                    {target.mapping.defaultEnvironment === "production"
                      ? gt`Production`
                      : gt`Preview`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="preview">{gt`Preview`}</SelectItem>
                  <SelectItem value="production">{gt`Production`}</SelectItem>
                </SelectPopup>
              </Select>
              {onEditEnv ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canDeploy || !targetReady}
                  onClick={onEditEnv}
                >
                  <KeyRoundIcon />
                  <T>Env vars</T>
                </Button>
              ) : null}
            </>
          ) : null}
          {onDeploy ? (
            <Button size="xs" disabled={!canDeploy || !targetReady} onClick={onDeploy}>
              <RocketIcon />
              <T>Deploy</T>
            </Button>
          ) : null}
        </div>
      }
    />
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

function ProjectDomains({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const query = useEnvironmentQuery(
    deployEnvironment.domains({ environmentId, input: { projectId } }),
  );
  const domains = query.data ?? [];
  if (domains.length === 0) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {domains.map((domain) => (
        <a
          key={JSON.stringify([domain.name, domain.url])}
          href={domain.url ?? `https://${domain.name}`}
          target="_blank"
          rel="noreferrer"
          className="font-mono text-xs underline"
        >
          {domain.name}
          {domain.verified === false ? " ⚠" : ""}
        </a>
      ))}
    </span>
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
          {approval.operation === "rollback" ? (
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
            <span className="block font-mono text-xs">{approval.directory}</span>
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
            {approval.operation === "rollback" ? (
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
}: {
  readonly scratch: boolean;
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
  const [logsOpen, setLogsOpen] = useState(false);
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
          <DeployLogsSheet
            open={logsOpen}
            onClose={() => setLogsOpen(false)}
            environmentId={environmentId}
            deployment={deployment}
          />
        </>
      }
      control={
        <div className="flex gap-2">
          <Button size="xs" variant="outline" onClick={() => setLogsOpen(true)}>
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
    />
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

function DeployLogsSheet({
  open,
  onClose,
  environmentId,
  deployment,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly deployment: DeployRecord;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetPopup side="right" className="w-[min(90vw,40rem)]">
        <SheetHeader>
          <SheetTitle>
            <T>
              Logs for <Var>{deployment.deploymentId}</Var>
            </T>
          </SheetTitle>
        </SheetHeader>
        {open ? <DeployLogLines environmentId={environmentId} deployment={deployment} /> : null}
      </SheetPopup>
    </Sheet>
  );
}

function DeployLogLines({
  environmentId,
  deployment,
}: {
  readonly environmentId: EnvironmentId;
  readonly deployment: DeployRecord;
}) {
  const gt = useGT();
  const logs = useEnvironmentQuery(
    deployEnvironment.logs({
      environmentId,
      input: {
        accountId: deployment.accountId,
        deploymentId: deployment.deploymentId,
        follow: true,
      },
    }),
  );
  const lines = logs.data ?? [];
  return (
    <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-4 pb-4 font-mono text-xs">
      {lines.length > 0 ? lines.join("\n") : (logs.error ?? gt`Waiting for log lines…`)}
    </pre>
  );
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
          <div className="space-y-3">
            {approval ? (
              <p className="text-sm">
                <T>
                  This thread does not have Full access, so the deploy waits for your approval. It
                  will deploy <Var>{approval.branch ?? ""}</Var> to{" "}
                  <Var>{approval.environment}</Var>.
                </T>
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-3 text-sm">
                  <T>Environment</T>
                  <Select
                    value={environment}
                    onValueChange={(next) => {
                      if (next === "preview" || next === "production") setEnvironment(next);
                    }}
                  >
                    <SelectTrigger size="sm" className="w-40">
                      <SelectValue>
                        {environment === "production" ? gt`Production` : gt`Preview`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="preview">{gt`Preview`}</SelectItem>
                      <SelectItem value="production">{gt`Production`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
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
                <T>Deploy</T>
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
