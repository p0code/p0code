import * as Schema from "effect/Schema";

import { AccountProfileId } from "./accountProfile.ts";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PluginId } from "./plugins.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/**
 * Deploys run through built-in deploy providers (such as Vercel and Cloudflare) or third-party
 * `deploy:provider` plugins. The host owns account names, profiles, mappings, history and
 * approvals; credentials stay in the host's secret store keyed by provider and `accountId`.
 * Tokens only travel inward once in `DeployLinkInput` and are never stored or returned here.
 */

/** Where a deployment goes. */
export const DeployEnvironment = Schema.Literals(["preview", "production"]);
export type DeployEnvironment = typeof DeployEnvironment.Type;

/** How deployment artifacts are supplied to a provider. */
export const DeploySourceKind = Schema.Literals(["local-build", "git"]);
export type DeploySourceKind = typeof DeploySourceKind.Type;

/** Where a deploy provider comes from. */
export const DeployProviderOrigin = Schema.Literals(["builtin", "plugin"]);
export type DeployProviderOrigin = typeof DeployProviderOrigin.Type;

/** Operations a deploy provider can advertise support for. */
export const DeployProviderOperation = Schema.Literals([
  "link",
  "unlink",
  "status",
  "list-projects",
  "deploy",
  "deployment-status",
  "logs",
  "rollback",
  "list-domains",
  "set-env",
]);
export type DeployProviderOperation = typeof DeployProviderOperation.Type;

export const ALL_DEPLOY_PROVIDER_OPERATIONS: ReadonlyArray<DeployProviderOperation> = [
  "link",
  "unlink",
  "status",
  "list-projects",
  "deploy",
  "deployment-status",
  "logs",
  "rollback",
  "list-domains",
  "set-env",
];

/** Which environment a variable applies to; `development` is never deployed to. */
export const DeployEnvTarget = Schema.Literals(["production", "preview", "development"]);
export type DeployEnvTarget = typeof DeployEnvTarget.Type;

export const DeployEnvVars = Schema.Record(Schema.String, Schema.String);
export type DeployEnvVars = typeof DeployEnvVars.Type;

/** What a provider project is, so nothing has to guess from an id prefix. */
export const DeployTargetKind = Schema.Literals([
  "pages",
  "worker",
  "vercel-project",
  "docker-app",
]);
export type DeployTargetKind = typeof DeployTargetKind.Type;

/** One linked account of a provider, made by the host when someone links it. */
export const DeployAccountId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type DeployAccountId = typeof DeployAccountId.Type;

/** Something worth showing that does not stop the account working, e.g. a missing scope. */
export const DeployWarning = Schema.Struct({
  code: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type DeployWarning = typeof DeployWarning.Type;

// ── What a provider plugin implements ──────────────────────────────────────────────────────────

/**
 * The account a call is for. The plugin keys its stored credential by `accountId`; `teamId` is
 * the provider's team or account id when the person gave one (or the link result named one).
 */
export const DeployAccountRef = Schema.Struct({
  accountId: DeployAccountId,
  teamId: Schema.optionalKey(TrimmedNonEmptyString),
  cliSubject: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DeployAccountRef = typeof DeployAccountRef.Type;

/** A token typed into Settings, or nothing to start (or finish) the provider's own sign-in. */
export const DeployLinkInput = Schema.Struct({
  account: DeployAccountRef,
  token: Schema.optionalKey(Schema.String),
});
export type DeployLinkInput = typeof DeployLinkInput.Type;

/** Linked now, or waiting for the person to finish signing in at `authorizeUrl`. */
export const DeployLinkResult = Schema.Union([
  Schema.TaggedStruct("linked", {
    accountLabel: TrimmedNonEmptyString,
    /** The team or account id the credential belongs to, when the provider found one. */
    teamId: Schema.optionalKey(TrimmedNonEmptyString),
    warnings: Schema.optionalKey(Schema.Array(DeployWarning)),
  }),
  Schema.TaggedStruct("pending", { authorizeUrl: TrimmedNonEmptyString }),
]);
export type DeployLinkResult = typeof DeployLinkResult.Type;

export const DeployLinkState = Schema.Literals(["unlinked", "linked", "expired", "error"]);
export type DeployLinkState = typeof DeployLinkState.Type;

export const DeployProviderStatus = Schema.Struct({
  state: DeployLinkState,
  accountLabel: Schema.NullOr(Schema.String),
  /** Stable provider identity, independent of display names; scoped further by the account's team. */
  identity: Schema.optionalKey(TrimmedNonEmptyString),
  /** The provider's own line about the account, e.g. why it is in error. */
  message: Schema.NullOr(Schema.String),
  warnings: Schema.optionalKey(Schema.Array(DeployWarning)),
});
export type DeployProviderStatus = typeof DeployProviderStatus.Type;

export const DeployProviderProject = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  kind: DeployTargetKind,
  url: Schema.optionalKey(Schema.String),
  /** The app's own name when `name` is a longer path, e.g. "shop / production / web". */
  appName: Schema.optionalKey(TrimmedNonEmptyString),
  /** `owner/repo` of the Git repository the app builds from, when the provider knows it. */
  repository: Schema.optionalKey(TrimmedNonEmptyString),
  /** Not an existing app: choosing it creates a new one on the first deploy. */
  createsNew: Schema.optionalKey(Schema.Boolean),
});
export type DeployProviderProject = typeof DeployProviderProject.Type;

/** A provider project, as the host mapped it. */
export const DeployTarget = Schema.Struct({ kind: DeployTargetKind, id: TrimmedNonEmptyString });
export type DeployTarget = typeof DeployTarget.Type;

export const DeploySource = Schema.Struct({
  kind: DeploySourceKind,
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  /** The project being deployed; absent only for callers from before it was sent. */
  projectId: Schema.optionalKey(ProjectId),
  /** Absolute: the project's (or the thread's worktree's) root on this machine. */
  projectRoot: Schema.optionalKey(TrimmedNonEmptyString),
  projectName: Schema.optionalKey(TrimmedNonEmptyString),
  /** Absolute: where to build or upload from; the root, or a folder inside it. */
  directory: Schema.optionalKey(TrimmedNonEmptyString),
  /** Build-time variables. */
  env: Schema.optionalKey(DeployEnvVars),
  /** A config snapshot's digest an approval checked, so the provider can verify what it reads. */
  providerConfigHash: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DeploySource = typeof DeploySource.Type;

/** Container paths only. p0server checks overlaps and reserved directories before building. */
export const DeployStoragePath = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^(\/[A-Za-z0-9._-]+)+$/),
);
export const DeployStorage = Schema.Array(DeployStoragePath).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(10),
);

export const DeployProviderDeployInput = Schema.Struct({
  storage: Schema.optionalKey(DeployStorage),
  account: DeployAccountRef,
  target: DeployTarget,
  source: DeploySource,
  environment: DeployEnvironment,
  /** Runtime variables for this deployment. */
  envVars: Schema.optionalKey(DeployEnvVars),
});
export type DeployProviderDeployInput = typeof DeployProviderDeployInput.Type;

export const DeployResult = Schema.Struct({
  deploymentId: TrimmedNonEmptyString,
  url: Schema.optionalKey(Schema.String),
});
export type DeployResult = typeof DeployResult.Type;

export const DeploymentState = Schema.Literals([
  "queued",
  "building",
  "ready",
  "error",
  "canceled",
]);
export type DeploymentState = typeof DeploymentState.Type;

export const isFinalDeploymentState = (state: DeploymentState): boolean =>
  state === "ready" || state === "error" || state === "canceled";

export const DeploymentStatus = Schema.Struct({
  /** Absent on older servers. An empty array means no folders are mounted. */
  storage: Schema.optionalKey(Schema.Array(Schema.String)),
  deploymentId: TrimmedNonEmptyString,
  state: DeploymentState,
  url: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type DeploymentStatus = typeof DeploymentStatus.Type;

export const DeployDeploymentRequest = Schema.Struct({
  account: DeployAccountRef,
  deploymentId: TrimmedNonEmptyString,
});
export type DeployDeploymentRequest = typeof DeployDeploymentRequest.Type;

export const DeployLogsRequest = Schema.Struct({
  account: DeployAccountRef,
  deploymentId: TrimmedNonEmptyString,
  follow: Schema.optionalKey(Schema.Boolean),
});
export type DeployLogsRequest = typeof DeployLogsRequest.Type;

export const DeployTargetRequest = Schema.Struct({
  account: DeployAccountRef,
  target: DeployTarget,
  projectId: Schema.optionalKey(ProjectId),
  environment: Schema.optionalKey(DeployEnvironment),
});
export type DeployTargetRequest = typeof DeployTargetRequest.Type;

export const DeployRollbackInput = Schema.Struct({
  account: DeployAccountRef,
  target: DeployTarget,
  /** The deployment to restore; absent rolls back to the one before the current. */
  deploymentId: Schema.optionalKey(TrimmedNonEmptyString),
  /** As `DeploySource.providerConfigHash`. */
  providerConfigHash: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DeployRollbackInput = typeof DeployRollbackInput.Type;

/** Sets `vars` and deletes `remove` for one environment of a target. */
export const DeployProviderSetEnvInput = Schema.Struct({
  account: DeployAccountRef,
  target: DeployTarget,
  environment: DeployEnvTarget,
  vars: DeployEnvVars,
  /** Store the values as secrets (write-only on the provider) instead of plain text. */
  secret: Schema.Boolean,
  remove: Schema.Array(TrimmedNonEmptyString),
});
export type DeployProviderSetEnvInput = typeof DeployProviderSetEnvInput.Type;

export const DeployDomain = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["generated", "custom"])),
  settingsUrl: Schema.optionalKey(Schema.String),
  cnameTarget: Schema.optionalKey(Schema.String),
  name: TrimmedNonEmptyString,
  url: Schema.optionalKey(Schema.String),
  verified: Schema.optionalKey(Schema.Boolean),
  /** What the last check found, and what to fix when `verified` is false. */
  message: Schema.optionalKey(Schema.String),
});
export type DeployDomain = typeof DeployDomain.Type;

// ── Host state and RPCs ────────────────────────────────────────────────────────────────────────

/** A linked account as the host keeps it: names and profiles, never a credential. */
export const DeployAccount = Schema.Struct({
  id: DeployAccountId,
  pluginId: PluginId,
  /** The person's name for it, e.g. "Business-A"; null shows the provider's own label. */
  label: Schema.NullOr(TrimmedNonEmptyString),
  teamId: Schema.NullOr(TrimmedNonEmptyString),
  cliSubject: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  /** The account profiles it shows in; empty shows it in every profile. */
  profileIds: Schema.Array(AccountProfileId),
  createdAt: IsoDateTime,
});
export type DeployAccount = typeof DeployAccount.Type;

const { cliSubject: _cliSubject, ...publicAccountFields } = DeployAccount.fields;
export const DeployAccountSummary = Schema.Struct({
  ...publicAccountFields,
  auth: Schema.optionalKey(Schema.Literal("cli")),
  status: DeployProviderStatus,
});
export type DeployAccountSummary = typeof DeployAccountSummary.Type;

/** Where a local project deploys: one target of one linked account. */
export const DeployMappingTarget = Schema.Struct({
  accountId: DeployAccountId,
  targetKind: DeployTargetKind,
  targetId: TrimmedNonEmptyString,
  targetName: TrimmedNonEmptyString,
  defaultEnvironment: DeployEnvironment,
  /** A folder inside the project to deploy from, relative to its root. */
  directory: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DeployMappingTarget = typeof DeployMappingTarget.Type;

export const DeployProjectMapping = Schema.Struct({
  projectId: ProjectId,
  ...DeployMappingTarget.fields,
});
export type DeployProjectMapping = typeof DeployProjectMapping.Type;

export const DeployProviderLinkFields = Schema.Struct({
  accountIdLabel: TrimmedNonEmptyString,
  accountIdPlaceholder: TrimmedNonEmptyString,
  tokenLabel: TrimmedNonEmptyString,
  hint: TrimmedNonEmptyString,
});
export type DeployProviderLinkFields = typeof DeployProviderLinkFields.Type;

export const DeployProviderSummary = Schema.Struct({
  pluginId: PluginId,
  label: TrimmedNonEmptyString,
  icon: Schema.NullOr(Schema.String),
  /** Always true for built-in providers; for plugins, false when off in Plugins or failed to start. */
  running: Schema.Boolean,
  /** Whether this provider ships built into p0code or comes from an installed/bundled plugin. */
  origin: Schema.optionalKey(DeployProviderOrigin),
  /** Provider version (built-in package version or plugin manifest version). */
  version: Schema.optionalKey(TrimmedNonEmptyString),
  /** Short description shown in Settings → Deploy. */
  description: Schema.optionalKey(TrimmedNonEmptyString),
  /** Why the provider cannot be linked or used right now, e.g. no Claude account is set up. */
  unavailableReason: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /** One line shown where a person links an account, instead of the generic sign-in copy. */
  linkHint: Schema.optionalKey(TrimmedNonEmptyString),
  link: Schema.optionalKey(DeployProviderLinkFields),
  /** Operations the provider supports. */
  supportedOperations: Schema.optionalKey(Schema.Array(DeployProviderOperation)),
  cliAuth: Schema.optionalKey(Schema.Boolean),
  /** Target kinds this provider can deploy to (e.g. `vercel-project`, `pages`, `worker`). */
  supportedTargetKinds: Schema.optionalKey(Schema.Array(DeployTargetKind)),
  /** Source kinds this provider accepts (e.g. `git`, `local-build`). */
  supportedSourceKinds: Schema.optionalKey(Schema.Array(DeploySourceKind)),
  /**
   * Publishes through an agent of this driver. Linking names one provider instance of it as
   * `teamId`, and the account's publishes run there.
   */
  agentDriver: Schema.optionalKey(ProviderDriverKind),
  /** Linked accounts keep working, but no new account can be linked. */
  retired: Schema.optionalKey(Schema.Boolean),
  /** At most one account per environment, e.g. one that only uses this machine's own setup. */
  singleAccount: Schema.optionalKey(Schema.Boolean),
});
export type DeployProviderSummary = typeof DeployProviderSummary.Type;

export const DeployRecord = Schema.Struct({
  pluginId: PluginId,
  accountId: DeployAccountId,
  deploymentId: TrimmedNonEmptyString,
  projectId: ProjectId,
  /** The thread that shipped it, when one asked. */
  threadId: Schema.NullOr(ThreadId),
  targetKind: DeployTargetKind,
  targetName: Schema.String,
  environment: DeployEnvironment,
  branch: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  state: DeploymentState,
  createdAt: IsoDateTime,
});
export type DeployRecord = typeof DeployRecord.Type;

export const DeployApprovalId = TrimmedNonEmptyString;

/** A held deploy, rollback or storage migration; absent means a legacy deploy request. */
export const DeployApprovalOperation = Schema.Literals(["deploy", "rollback", "add-storage"]);
export type DeployApprovalOperation = typeof DeployApprovalOperation.Type;

export const DeployPendingApproval = Schema.Struct({
  /** What the thread asked to do; absent in records from before rollbacks were held. */
  operation: Schema.optionalKey(DeployApprovalOperation),
  id: DeployApprovalId,
  projectId: ProjectId,
  pluginId: PluginId,
  accountId: DeployAccountId,
  targetName: Schema.String,
  environment: DeployEnvironment,
  branch: Schema.NullOr(Schema.String),
  /** Build directory, or the one container directory to preserve for add-storage. */
  directory: Schema.NullOr(Schema.String),
  /** Hosts, forwarded variables or other facts the person should see before approving. */
  details: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A digest of the provider config the card describes; approval refuses a changed one. */
  configHash: Schema.optionalKey(TrimmedNonEmptyString),
  threadId: ThreadId,
  requestedAt: IsoDateTime,
});
export type DeployPendingApproval = typeof DeployPendingApproval.Type;

/** Everything the active account profile can see; other profiles' accounts are left out. */
export const DeployOverview = Schema.Struct({
  activeProfileId: Schema.NullOr(AccountProfileId),
  providers: Schema.Array(DeployProviderSummary),
  accounts: Schema.Array(DeployAccountSummary),
  mappings: Schema.Record(ProjectId, DeployProjectMapping),
  /** Recent deployments, newest first, kept across restarts and capped per project. */
  deployments: Schema.Array(DeployRecord),
  approvals: Schema.Array(DeployPendingApproval),
  /** Other profiles' accounts with live status; sent only when includeOtherProfiles is asked for. */
  otherProfileAccounts: Schema.optionalKey(Schema.Array(DeployAccountSummary)),
  /** How many accounts other profiles use, so a plain overview can say accounts are hidden. */
  otherProfileAccountCount: Schema.optionalKey(Schema.Int),
});
export type DeployOverview = typeof DeployOverview.Type;

export const DeployAccountInput = Schema.Struct({ accountId: DeployAccountId });
export type DeployAccountInput = typeof DeployAccountInput.Type;

export const DeployCliInput = Schema.Struct({
  pluginId: PluginId,
  accountId: Schema.optionalKey(DeployAccountId),
});
export type DeployCliInput = typeof DeployCliInput.Type;

export const DeployCliStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["missing", "signed-out", "error"]) }),
  Schema.Struct({
    state: Schema.Literal("signed-in"),
    label: TrimmedNonEmptyString,
    teamId: Schema.NullOr(TrimmedNonEmptyString),
    /** Whether the CLI user matches the linked identity. Reconnect keeps the saved team. */
    matchesAccount: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type DeployCliStatus = typeof DeployCliStatus.Type;

export const DeployCliLoginInput = Schema.Struct({
  ...DeployCliInput.fields,
  accountId: Schema.optionalKey(DeployAccountId),
});
export type DeployCliLoginInput = typeof DeployCliLoginInput.Type;

export const DeployCliLoginEvent = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("waiting"),
    authorizationUrl: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    state: Schema.Literal("linked"),
    accountId: DeployAccountId,
    accountLabel: Schema.optionalKey(TrimmedNonEmptyString),
    existing: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type DeployCliLoginEvent = typeof DeployCliLoginEvent.Type;

/** Links a new account, or relinks `accountId`. */
export const DeployLinkRpcInput = Schema.Struct({
  pluginId: PluginId,
  accountId: Schema.optionalKey(DeployAccountId),
  label: Schema.optionalKey(TrimmedNonEmptyString),
  teamId: Schema.optionalKey(TrimmedNonEmptyString),
  token: Schema.optionalKey(Schema.String),
  auth: Schema.optionalKey(Schema.Literal("cli")),
  /** Absent puts a new account in the active profile (or every profile when none is active). */
  profileIds: Schema.optionalKey(Schema.Array(AccountProfileId)),
});
export type DeployLinkRpcInput = typeof DeployLinkRpcInput.Type;

export const DeployLinkRpcResult = Schema.Struct({
  accountId: DeployAccountId,
  result: DeployLinkResult,
  /** The account was already linked, so its sign-in was refreshed instead of adding another. */
  existing: Schema.optionalKey(Schema.Boolean),
});
export type DeployLinkRpcResult = typeof DeployLinkRpcResult.Type;

export const DeployUpdateAccountInput = Schema.Struct({
  accountId: DeployAccountId,
  label: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  enabled: Schema.optionalKey(Schema.Boolean),
  profileIds: Schema.optionalKey(Schema.Array(AccountProfileId)),
});
export type DeployUpdateAccountInput = typeof DeployUpdateAccountInput.Type;

export const DeployMapProjectInput = Schema.Struct({
  projectId: ProjectId,
  mapping: Schema.NullOr(DeployMappingTarget),
});
export type DeployMapProjectInput = typeof DeployMapProjectInput.Type;

export const DeployStartInput = Schema.Struct({
  storage: Schema.optionalKey(DeployStorage),
  /** Exact app name requested for the first No project deployment. */
  appName: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: ProjectId,
  /** The account the deploy targets; it must be the one the project is mapped to. */
  accountId: DeployAccountId,
  /** Absent uses the mapping's default environment. */
  environment: Schema.optionalKey(DeployEnvironment),
  sourceKind: DeploySourceKind,
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  /** Relative to the project root (or absolute inside it); absent uses the mapping's. */
  directory: Schema.optionalKey(TrimmedNonEmptyString),
  /** Lets `directory` point outside the project. */
  allowOutsideProject: Schema.optionalKey(Schema.Boolean),
  envVars: Schema.optionalKey(DeployEnvVars),
  /** The thread asking. A thread below Full access gets an approval request instead. */
  threadId: Schema.optionalKey(ThreadId),
  /** A thread whose checkout to deploy from; a person's own click, which needs no approval. */
  sourceThreadId: Schema.optionalKey(ThreadId),
});
export type DeployStartInput = typeof DeployStartInput.Type;

export const DeployStartResult = Schema.Union([
  Schema.TaggedStruct("started", { deployment: DeployRecord }),
  Schema.TaggedStruct("approval-required", { approval: DeployPendingApproval }),
]);
export type DeployStartResult = typeof DeployStartResult.Type;

export const DeployDecideApprovalInput = Schema.Struct({
  approvalId: DeployApprovalId,
  approve: Schema.Boolean,
});
export type DeployDecideApprovalInput = typeof DeployDecideApprovalInput.Type;

export const DeployDeploymentInput = Schema.Struct({
  accountId: DeployAccountId,
  deploymentId: TrimmedNonEmptyString,
});
export type DeployDeploymentInput = typeof DeployDeploymentInput.Type;

export const DeployLogsInput = Schema.Struct({
  accountId: DeployAccountId,
  deploymentId: TrimmedNonEmptyString,
  follow: Schema.optionalKey(Schema.Boolean),
});
export type DeployLogsInput = typeof DeployLogsInput.Type;

export const DeployProjectInput = Schema.Struct({ projectId: ProjectId });
export type DeployProjectInput = typeof DeployProjectInput.Type;

/** Providers whose existing apps Deploy looks for, so a project can link one instead of creating it. */
export const DEPLOY_DISCOVERY_PROVIDER_IDS: ReadonlyArray<string> = ["vercel", "dokploy"];

/** Why discovery thinks a provider app is the project's: a `vercel link`, the Git repo, or its name. */
export const DeployDiscoveryMatch = Schema.Literals(["vercel-link", "repository", "name"]);
export type DeployDiscoveryMatch = typeof DeployDiscoveryMatch.Type;

/** An existing app in one linked account that the project could deploy to. */
export const DeployDiscoveredTarget = Schema.Struct({
  accountId: DeployAccountId,
  pluginId: PluginId,
  project: DeployProviderProject,
  match: DeployDiscoveryMatch,
});
export type DeployDiscoveredTarget = typeof DeployDiscoveredTarget.Type;

/** Matches across the active profile's enabled accounts, best first; accounts that failed say why. */
export const DeployDiscoverResult = Schema.Struct({
  targets: Schema.Array(DeployDiscoveredTarget),
  failures: Schema.Array(Schema.Struct({ accountId: DeployAccountId, message: Schema.String })),
});
export type DeployDiscoverResult = typeof DeployDiscoverResult.Type;

/** Maps the project to an app that already exists in the account; it never deploys or creates. */
export const DeployLinkExistingInput = Schema.Struct({
  projectId: ProjectId,
  accountId: DeployAccountId,
  targetId: TrimmedNonEmptyString,
  /** Absent uses production for Docker apps and preview otherwise. */
  defaultEnvironment: Schema.optionalKey(DeployEnvironment),
});
export type DeployLinkExistingInput = typeof DeployLinkExistingInput.Type;

export const DeployProjectRollbackInput = Schema.Struct({
  projectId: ProjectId,
  deploymentId: Schema.optionalKey(TrimmedNonEmptyString),
  /** The thread asking. A thread below Full access holds the rollback for approval. */
  threadId: Schema.optionalKey(ThreadId),
});
export type DeployProjectRollbackInput = typeof DeployProjectRollbackInput.Type;

export const DeploySetEnvInput = Schema.Struct({
  projectId: ProjectId,
  environment: DeployEnvTarget,
  vars: DeployEnvVars,
  secret: Schema.optionalKey(Schema.Boolean),
  remove: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type DeploySetEnvInput = typeof DeploySetEnvInput.Type;

/** The last or ongoing self-update a deploy server reports. */
export const DeployServerUpdateAttempt = Schema.Struct({
  state: Schema.Literals(["idle", "pending", "running", "failed", "done"]),
  target: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
});
export type DeployServerUpdateAttempt = typeof DeployServerUpdateAttempt.Type;

/**
 * A linked deploy server that p0code can keep on its own release (a p0server box). `version` is
 * null when the server did not answer, and `problem` then says why.
 */
export const DeployServerHost = Schema.Struct({
  accountId: DeployAccountId,
  label: Schema.String,
  host: Schema.String,
  version: Schema.NullOr(Schema.String),
  /** False when the server was installed before it could update itself. */
  canUpdate: Schema.Boolean,
  update: Schema.optionalKey(DeployServerUpdateAttempt),
  problem: Schema.optionalKey(Schema.String),
});
export type DeployServerHost = typeof DeployServerHost.Type;

export const DeployServerUpdateInput = Schema.Struct({
  accountId: DeployAccountId,
  /** A p0code release version without the leading `v`. */
  version: TrimmedNonEmptyString,
});
export type DeployServerUpdateInput = typeof DeployServerUpdateInput.Type;

/** "current": the server already ran the version, so nothing restarted. */
export const DeployServerUpdateResult = Schema.Struct({
  status: Schema.Literals(["updated", "current"]),
  version: Schema.String,
});
export type DeployServerUpdateResult = typeof DeployServerUpdateResult.Type;

export const DeployErrorReason = Schema.Literals([
  "unknown-provider",
  "provider-off",
  "unknown-account",
  "account-disabled",
  "not-in-profile",
  "account-mismatch",
  "not-mapped",
  "unknown-project",
  "outside-project",
  "unknown-approval",
  "approval-required",
  "managed-policy",
  "provider-failed",
  "storage-failed",
]);
export type DeployErrorReason = typeof DeployErrorReason.Type;

export class DeployError extends Schema.TaggedError<DeployError>()("DeployError", {
  reason: DeployErrorReason,
  message: Schema.String,
}) {}

/** Whether an account shows while `activeProfileId` is active; untagged accounts show in all. */
export const isDeployAccountInProfile = (
  account: Pick<DeployAccount, "profileIds">,
  activeProfileId: AccountProfileId | null,
): boolean =>
  activeProfileId === null ||
  account.profileIds.length === 0 ||
  account.profileIds.includes(activeProfileId);
