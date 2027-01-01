import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthDiagnosticsReadScope,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthAdministrativeClientScopes,
  AuthDeployOperateScope,
  AuthFilesystemReadScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthRelayConfigureScope,
  AuthPluginsManageScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import {
  PublicTunnelCreateInput,
  PublicTunnelDecideRequestInput,
  PublicTunnelUpdateInput,
} from "./publicTunnels.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.serverSandboxOptions]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunSandboxCode]: AuthTerminalOperateScope,
  [WS_METHODS.serverRelayPairPeer]: AuthAccessWriteScope,
  [WS_METHODS.serverRelaySetAccountPairing]: AuthRelayWriteScope,
  [WS_METHODS.serverRelayLink]: AuthRelayWriteScope,
  [WS_METHODS.serverRelayUnlink]: AuthRelayWriteScope,
  [WS_METHODS.serverRelayUpdate]: AuthRelayWriteScope,
  [WS_METHODS.serverExposePort]: AuthRelayWriteScope,
  [WS_METHODS.serverUnexposePort]: AuthRelayWriteScope,
  [WS_METHODS.serverPortLink]: AuthTerminalOperateScope,
  [WS_METHODS.tunnelsCreate]: AuthRelayWriteScope,
  [WS_METHODS.tunnelsUpdate]: AuthRelayWriteScope,
  [WS_METHODS.tunnelsRotate]: AuthRelayWriteScope,
  [WS_METHODS.tunnelsRemove]: AuthRelayWriteScope,
  [WS_METHODS.tunnelsStopAll]: AuthRelayWriteScope,
  [WS_METHODS.tunnelsLink]: AuthAccessWriteScope,
  [WS_METHODS.tunnelsDecideRequest]: AuthRelayWriteScope,
  [WS_METHODS.dataRestorePending]: AuthPluginsManageScope,
  [WS_METHODS.dataRestoreApprove]: AuthPluginsManageScope,
  [WS_METHODS.dataRestoreCancel]: AuthPluginsManageScope,
  [WS_METHODS.pluginsSubscribe]: AuthPluginsManageScope,
  [WS_METHODS.pluginsInstalledList]: AuthPluginsManageScope,
  [WS_METHODS.toolsSkillManager]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopList]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopEntry]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopRefresh]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopInstall]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopUpdate]: AuthPluginsManageScope,
  [WS_METHODS.pluginsShopUninstall]: AuthPluginsManageScope,
  [WS_METHODS.pluginsInstall]: AuthPluginsManageScope,
  [WS_METHODS.pluginsConsent]: AuthPluginsManageScope,
  [WS_METHODS.pluginsUpdate]: AuthPluginsManageScope,
  [WS_METHODS.pluginsRemove]: AuthPluginsManageScope,
  [WS_METHODS.pluginsRollback]: AuthPluginsManageScope,
  [WS_METHODS.pluginsSetEnabled]: AuthPluginsManageScope,
  [WS_METHODS.pluginsInvoke]: AuthPluginsManageScope,
  [WS_METHODS.pluginsTokscaleUsage]: AuthPluginsManageScope,
  [WS_METHODS.t3ConnectSubscribe]: AuthRelayConfigureScope,
  [WS_METHODS.t3ConnectInvoke]: AuthRelayConfigureScope,
  [WS_METHODS.t3ConnectPair]: AuthRelayConfigureScope,
  // Deploy: linking stores a provider credential (in the plugin's storage), as a provider
  // sign-in does; mapping a project is a setting; deploying, rolling back and setting a
  // project's variables change what runs in production, as operating a thread does.
  [WS_METHODS.deployCliLogin]: AuthProvidersManageScope,
  [WS_METHODS.deployCliInstall]: AuthProvidersManageScope,
  [WS_METHODS.deployLink]: AuthProvidersManageScope,
  [WS_METHODS.deployUnlink]: AuthProvidersManageScope,
  [WS_METHODS.deployUpdateAccount]: AuthProvidersManageScope,
  [WS_METHODS.deployMapProject]: AuthSettingsWriteScope,
  [WS_METHODS.deployLinkExisting]: AuthSettingsWriteScope,
  [WS_METHODS.deployStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.deployDecideApproval]: AuthOrchestrationOperateScope,
  [WS_METHODS.deployRollback]: AuthOrchestrationOperateScope,
  [WS_METHODS.deploySetEnv]: AuthOrchestrationOperateScope,
  // Restarts the deploy server on a new release, as updating a p0code server does.
  [WS_METHODS.deployUpdateServerHost]: AuthEnvironmentMaintainScope,
  // Docker deploys run containers on this machine, so they have their own scope a narrow
  // token (CI, scripts) can hold without operating threads.
  [WS_METHODS.dockerDeploy]: AuthDeployOperateScope,
  [WS_METHODS.dockerAction]: AuthDeployOperateScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // Launching and following up spend the provider account's cloud work, as operating a thread does.
  [WS_METHODS.cloudAgentsLaunch]: AuthOrchestrationOperateScope,
  [WS_METHODS.cloudAgentsFollowUp]: AuthOrchestrationOperateScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverInspectStorage]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverPurgeAgentStorage]: AuthSettingsWriteScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  [WS_METHODS.serverPurgeDependencyFolders]: AuthSettingsWriteScope,
  // Moving old credentials into p0code changes what this home stores.
  [WS_METHODS.serverImportLegacyKeychain]: AuthSettingsWriteScope,
  // Consent decides which home the next start uses, as saving settings does.
  [WS_METHODS.t3ImportAccept]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  [WS_METHODS.secretsLocal]: AuthProvidersManageScope,
  [WS_METHODS.secretsThreadKeys]: AuthProvidersManageScope,
  [WS_METHODS.secretsProjectKeys]: AuthProvidersManageScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverListCustomProviderModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveToProject]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.retractSteer]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeTunnelCreate = Schema.decodeUnknownSync(PublicTunnelCreateInput);
const decodeTunnelUpdate = Schema.decodeUnknownSync(PublicTunnelUpdateInput);
const decodeTunnelDecideRequest = Schema.decodeUnknownSync(PublicTunnelDecideRequestInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  // Sandbox runs use the host owner's container engine or cloud account.
  if (method === WS_METHODS.serverSandboxOptions || method === WS_METHODS.serverRunSandboxCode)
    return AuthAdministrativeClientScopes;
  if (method === WS_METHODS.serverRelayPairPeer) return AuthStandardClientScopes;
  if (
    method === WS_METHODS.serverReadAgentScreen ||
    method === WS_METHODS.serverControlAgentDesktop
  )
    return AuthStandardClientScopes;
  if (method === WS_METHODS.cloudAgentsLaunch || method === WS_METHODS.cloudAgentsFollowUp)
    return [AuthProvidersManageScope, AuthOrchestrationOperateScope];
  if (
    method === WS_METHODS.serverRelaySetAccountPairing ||
    method === WS_METHODS.serverRelayLink ||
    method === WS_METHODS.serverRelayUnlink ||
    method === WS_METHODS.serverRelayUpdate
  )
    return [AuthAccessWriteScope, AuthRelayWriteScope, AuthRelayConfigureScope];
  if (method === WS_METHODS.serverExposePort)
    return [AuthAccessWriteScope, AuthRelayWriteScope, AuthTerminalOperateScope];
  if (method === WS_METHODS.serverPortLink) return [AuthAccessWriteScope, AuthTerminalOperateScope];
  if (method === WS_METHODS.tunnelsCreate && input !== undefined) {
    const payload = decodeTunnelCreate(input);
    return [
      AuthRelayWriteScope,
      AuthAccessWriteScope,
      payload.target.kind === "port" ? AuthTerminalOperateScope : AuthFilesystemReadScope,
    ];
  }
  if (method === WS_METHODS.tunnelsUpdate && input !== undefined) {
    const payload = decodeTunnelUpdate(input);
    return payload.enabled === true || payload.expiresAt !== undefined
      ? [AuthRelayWriteScope, AuthAccessWriteScope]
      : [AuthRelayWriteScope];
  }
  if (method === WS_METHODS.tunnelsDecideRequest && input !== undefined) {
    const payload = decodeTunnelDecideRequest(input);
    return payload.approve ? [AuthRelayWriteScope, AuthAccessWriteScope] : [AuthRelayWriteScope];
  }
  if (method === WS_METHODS.tunnelsLink) return [AuthAccessWriteScope, AuthRelayReadScope];
  // Rotating answers with a working link, as `tunnelsLink` does.
  if (method === WS_METHODS.tunnelsRotate) return [AuthRelayWriteScope, AuthAccessWriteScope];

  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode !== "local" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
