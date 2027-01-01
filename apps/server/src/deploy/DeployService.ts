/**
 * Settings → Deploy host service. Provider ids resolve to a built-in (Vercel, Cloudflare, p0server,
 * a p0deploy SSH server or an AI-hosted page) first, then a `deploy:provider` plugin. Accounts are
 * profile-scoped; non-full-access threads need approval.
 */
import {
  type AccountProfileId,
  ALL_DEPLOY_PROVIDER_OPERATIONS,
  DOCKER_DEPLOY_PROVIDER_ID,
  DEPLOY_DISCOVERY_PROVIDER_IDS,
  type DeployAccount,
  type DeployCliLoginEvent,
  type DeployCliLoginInput,
  type DeployCliStatus,
  type DeployAccountRef,
  type DeployAccountSummary,
  type DeployDecideApprovalInput,
  type DeployDeploymentInput,
  type DeployDiscoveredTarget,
  type DeployDiscoverResult,
  type DeployDomain,
  DeployError,
  type DeployLinkRpcInput,
  type DeployLinkExistingInput,
  type DeployLinkRpcResult,
  type DeployLogsInput,
  type DeployMapProjectInput,
  type DeployOverview,
  type DeployPendingApproval,
  type DeployProjectMapping,
  type DeployProjectRollbackInput,
  type DeployProviderProject,
  type DeployProviderStatus,
  type DeployProviderSummary,
  type DeployRecord,
  type DeployResult,
  type DeployServerHost,
  type DeployServerUpdateInput,
  type DeployServerUpdateResult,
  type DeploySetEnvInput,
  type DeployStartInput,
  type DeployStartResult,
  type DeployUpdateAccountInput,
  type DeploymentStatus,
  isDeployAccountInProfile,
  isRuntimeModeAbove,
  managedNightlyDeniedMessage,
  managedUpdatesMessage,
  type ProjectId,
  type ProviderInteractionMode,
  resolveActiveAccountProfile,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import type { PluginError, StartedDeployProvider } from "@t3tools/plugin-api";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";

import * as P0Deploy from "@t3tools/p0deploy";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { PluginHost } from "../plugins/PluginHost.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BuiltinDeployProviders } from "./BuiltinDeployProviders.ts";
import { DeployStore } from "./DeployStore.ts";
import { compareMatches, matchProject, readLocalProjectHints } from "./discover.ts";
import { P0DEPLOY_PROVIDER_ID, splitDeploymentId } from "./p0deploy/provider.ts";
import { type P0ServerDomainChange, P0SERVER_PROVIDER_ID } from "./p0server/provider.ts";
import type { PortChange, PortResult } from "./p0server/ports.ts";
import { p0deployConfigHash } from "./p0deploy/snapshot.ts";

/** What the deploy gate and the folder check need to know about threads and projects. */
export class DeployWorkspace extends Context.Service<
  DeployWorkspace,
  {
    /** Null when the thread is unknown. */
    readonly thread: (threadId: ThreadId) => Effect.Effect<{
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode | undefined;
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly title?: string;
    } | null>;
    /** The project's folder on this machine; null when the project is unknown. */
    readonly projectRoot: (projectId: ProjectId) => Effect.Effect<string | null>;
    /** Whether the project is the shared No project workspace whose threads each have a folder. */
    readonly isScratchProject?: (projectId: ProjectId) => Effect.Effect<boolean>;
  }
>()("p0/deploy/DeployService/DeployWorkspace") {}

/** What a deploy request names: an account, a project's mapping, or a held approval. */
export type DeployRef =
  | { readonly accountId: string }
  | { readonly projectId: ProjectId }
  | { readonly approvalId: string };

export class DeployService extends Context.Service<
  DeployService,
  {
    readonly overview: Effect.Effect<DeployOverview, DeployError>;
    readonly overviewWithOtherProfiles: Effect.Effect<DeployOverview, DeployError>;
    readonly cliStatus: (
      pluginId: string,
      accountId?: string,
    ) => Effect.Effect<DeployCliStatus, DeployError>;
    readonly cliInstall: (pluginId: string) => Effect.Effect<DeployCliStatus, DeployError>;
    readonly cliLogin: (
      input: DeployCliLoginInput,
    ) => Stream.Stream<DeployCliLoginEvent, DeployError>;
    readonly link: (input: DeployLinkRpcInput) => Effect.Effect<DeployLinkRpcResult, DeployError>;
    readonly unlink: (accountId: string) => Effect.Effect<void, DeployError>;
    readonly updateAccount: (input: DeployUpdateAccountInput) => Effect.Effect<void, DeployError>;
    readonly listProjects: (
      accountId: string,
    ) => Effect.Effect<ReadonlyArray<DeployProviderProject>, DeployError>;
    readonly mapProject: (input: DeployMapProjectInput) => Effect.Effect<void, DeployError>;
    /** Existing Vercel and Dokploy apps the project looks like, from the visible enabled accounts. */
    readonly discover: (projectId: ProjectId) => Effect.Effect<DeployDiscoverResult, DeployError>;
    /** Maps the project to an app the account already has; never creates or deploys. */
    readonly linkExisting: (
      input: DeployLinkExistingInput,
    ) => Effect.Effect<DeployProjectMapping, DeployError>;
    /** Full-access threads and people deploy now; other threads file an approval request. */
    readonly start: (input: DeployStartInput) => Effect.Effect<DeployStartResult, DeployError>;
    readonly decideApproval: (
      input: DeployDecideApprovalInput,
    ) => Effect.Effect<DeployRecord | DeployResult | DeployPendingApproval | null, DeployError>;
    readonly status: (input: DeployDeploymentInput) => Effect.Effect<DeploymentStatus, DeployError>;
    readonly logs: (input: DeployLogsInput) => Stream.Stream<string, DeployError>;
    readonly rollback: (
      input: DeployProjectRollbackInput,
    ) => Effect.Effect<DeployResult, DeployError>;
    /** Checked now where the provider can. A No project thread names itself to reach its own app. */
    readonly domains: (
      projectId: ProjectId,
      threadId?: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DeployDomain>, DeployError>;
    readonly changeDomain: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly change: P0ServerDomainChange;
    }) => Effect.Effect<ReadonlyArray<DeployDomain>, DeployError>;
    readonly addStorage: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly app: string;
      readonly path: string;
      readonly requireApproval: boolean;
    }) => Effect.Effect<ReadonlyArray<string> | { readonly approvalId: string }, DeployError>;
    readonly ports: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly change?: PortChange;
      readonly allowGrant: boolean;
    }) => Effect.Effect<PortResult, DeployError>;
    readonly setEnv: (input: DeploySetEnvInput) => Effect.Effect<void, DeployError>;
    /** Enabled deploy servers in the active profile that can follow p0code's release. */
    readonly serverHosts: Effect.Effect<ReadonlyArray<DeployServerHost>, DeployError>;
    /** Moves one deploy server to a p0code release and waits for it to come back. */
    readonly updateServerHost: (
      input: DeployServerUpdateInput,
    ) => Effect.Effect<DeployServerUpdateResult, DeployError>;
    /** Whether any of these reaches the Docker provider, which needs `deploy:operate`. */
    readonly usesDocker: (...refs: ReadonlyArray<DeployRef>) => Effect.Effect<boolean, DeployError>;
    /** The project's folder on this server, when it knows it. */
    readonly projectRoot: (projectId: ProjectId) => Effect.Effect<string | null>;
    readonly getThreadTarget: DeployStore["Service"]["getThreadTarget"];
    /** Whether the project is the shared No project workspace. */
    readonly isScratchProject: (projectId: ProjectId) => Effect.Effect<boolean>;
  }
>()("p0/deploy/DeployService") {}

const UNLINKED: DeployProviderStatus = { state: "unlinked", accountLabel: null, message: null };

/** Removes a secret the caller just handed over from any text going back out. */
export const redact = (text: string, secret: string | undefined): string =>
  secret === undefined || secret.length < 4 ? text : text.split(secret).join("[redacted]");

const APP_NAME_MAX = 48;

const appSlug = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "app";

const threadIdPart = (threadId: ThreadId): string => {
  const normalized = threadId.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized !== "") return normalized.slice(-8);
  let hash = 2_166_136_261;
  for (let index = 0; index < threadId.length; index += 1) {
    hash = Math.imul(hash ^ threadId.charCodeAt(index), 16_777_619);
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(-6);
};

/**
 * A Docker/p0server app name for one No project thread: its title slug plus a stable suffix from
 * its thread id. `taken` names owned by someone else get a deterministic number after the suffix.
 */
export const threadAppName = (
  title: string,
  threadId: ThreadId,
  taken: ReadonlySet<string> = new Set(),
): string => {
  const slug = appSlug(title);
  const suffix = threadIdPart(threadId);
  for (let attempt = 1; ; attempt += 1) {
    const tail = attempt === 1 ? suffix : `${suffix}-${attempt}`;
    const room = APP_NAME_MAX - tail.length - 1;
    const head = slug.slice(0, Math.max(1, room)).replace(/-+$/g, "") || "app";
    const candidate = `${head}-${tail}`.slice(0, APP_NAME_MAX);
    if (!taken.has(candidate)) return candidate;
  }
};

const refOf = (account: DeployAccount): DeployAccountRef => ({
  accountId: account.id,
  ...(account.teamId === null ? {} : { teamId: account.teamId }),
  ...(account.cliSubject === undefined ? {} : { cliSubject: account.cliSubject }),
});

const make = Effect.gen(function* () {
  const host = yield* PluginHost;
  const builtins = yield* BuiltinDeployProviders;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workspace = yield* DeployWorkspace;
  const store = yield* DeployStore;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const accountLinks = yield* Semaphore.make(1);
  const storageRequests = yield* Semaphore.make(1);

  const isContained = (baseDir: string, candidate: string): boolean => {
    const relative = path.relative(baseDir, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  /** Resolves symlinks on the deepest existing ancestor so missing targets still catch escapes. */
  const realPathLoose = (target: string): Effect.Effect<string> =>
    Effect.suspend(function loop() {
      const resolved = path.resolve(target);
      return fs.realPath(resolved).pipe(
        Effect.catch(() => {
          const parent = path.dirname(resolved);
          if (parent === resolved) return Effect.succeed(resolved);
          return realPathLoose(parent).pipe(
            Effect.map((realParent) => path.join(realParent, path.basename(resolved))),
          );
        }),
      );
    });

  const fail = (reason: DeployError["reason"], message: string) =>
    Effect.fail(new DeployError({ reason, message }));

  const threadNeedsApproval = (
    thread: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode?: ProviderInteractionMode | undefined;
    } | null,
  ) =>
    thread === null ||
    thread.runtimeMode !== "full-access" ||
    (thread.interactionMode ?? "default") !== "default" ||
    isRuntimeModeAbove(thread.runtimeMode, settings.managedPolicy?.limits?.maxRuntimeMode);

  const isScratchProject = (projectId: ProjectId): Effect.Effect<boolean> =>
    (workspace.isScratchProject?.(projectId) ?? Effect.succeed(false)).pipe(
      Effect.orElseSucceed(() => false),
    );

  const providerFailed =
    (secret?: string, extraSecrets: ReadonlyArray<string> = []) =>
    (error: PluginError): DeployError => {
      let message = redact(error.message, secret);
      for (const value of extraSecrets) {
        message = redact(message, value);
      }
      return new DeployError({ reason: "provider-failed", message });
    };

  // Unreadable settings leave every account visible, as thread launches do.
  const activeProfile: Effect.Effect<AccountProfileId | null> = settings.getSettings.pipe(
    Effect.map((current) => resolveActiveAccountProfile(current)?.id ?? null),
    Effect.orElseSucceed(() => null),
  );

  const builtinFor = (providerId: string) =>
    builtins.find((builtin) => builtin.info.id === providerId);

  /** Plugin providers whose id a built-in does not already claim. */
  const pluginProviders = host.deployProviders.pipe(
    Effect.map((entries) => entries.filter((entry) => builtinFor(entry.manifest.id) === undefined)),
  );

  /** The running provider for an id (built-in first, then plugins); null when off or unknown. */
  const runningProvider = Effect.fn("DeployService.runningProvider")(function* (
    providerId: string,
  ) {
    const builtin = builtinFor(providerId);
    if (builtin !== undefined) return builtin.provider;
    const entry = (yield* pluginProviders).find(
      (candidate) => candidate.manifest.id === providerId,
    );
    return entry?.provider ?? null;
  });

  const requireProvider = Effect.fn("DeployService.requireProvider")(function* (pluginId: string) {
    const builtin = builtinFor(pluginId);
    if (builtin !== undefined) return builtin.provider;
    const entries = yield* pluginProviders;
    const entry = entries.find((candidate) => candidate.manifest.id === pluginId);
    if (entry === undefined) {
      return yield* fail(
        "unknown-provider",
        "No built-in provider or installed plugin provides this deploy target.",
      );
    }
    if (entry.provider === null) {
      return yield* fail("provider-off", `Turn on ${entry.manifest.name} in Plugins first.`);
    }
    return entry.provider;
  });

  const requireAnyAccount = Effect.fn("DeployService.requireAnyAccount")(function* (
    accountId: string,
  ) {
    const account = yield* store.getAccount(accountId);
    if (account === null)
      return yield* fail("unknown-account", "This deploy account is not linked.");
    return account;
  });

  /** The account, if it exists and the active profile shows it. */
  const requireAccount = Effect.fn("DeployService.requireAccount")(function* (accountId: string) {
    const account = yield* store.getAccount(accountId);
    if (account === null)
      return yield* fail("unknown-account", "This deploy account is not linked.");
    if (!isDeployAccountInProfile(account, yield* activeProfile)) {
      return yield* fail(
        "not-in-profile",
        "This deploy account is not in the active profile. Add it to the profile in Settings → Deploy.",
      );
    }
    return account;
  });

  const requireAccountProvider = Effect.fn("DeployService.requireAccountProvider")(function* (
    accountId: string,
    requireEnabled = true,
  ) {
    const account = yield* requireAccount(accountId);
    if (requireEnabled && account.enabled === false) {
      return yield* fail(
        "account-disabled",
        "Enable this deploy account in Settings → Deploy first.",
      );
    }
    return { account, ref: refOf(account), provider: yield* requireProvider(account.pluginId) };
  });

  const requireMapping = Effect.fn("DeployService.requireMapping")(function* (
    projectId: ProjectId,
    requireEnabled = true,
  ) {
    const mapping = yield* store.getMapping(projectId);
    if (mapping === null) {
      return yield* fail("not-mapped", "Choose a deploy target for this project first.");
    }
    return { mapping, ...(yield* requireAccountProvider(mapping.accountId, requireEnabled)) };
  });

  const isThreadScopedScratchMapping = (
    projectId: ProjectId,
    mapping: DeployProjectMapping,
    account: DeployAccount,
  ): Effect.Effect<boolean> =>
    isScratchProject(projectId).pipe(
      Effect.map(
        (scratch) =>
          scratch &&
          mapping.targetKind === "docker-app" &&
          (account.pluginId === DOCKER_DEPLOY_PROVIDER_ID ||
            account.pluginId === P0SERVER_PROVIDER_ID),
      ),
    );

  const requireThreadScopedAllowed = Effect.fn("DeployService.requireThreadScopedAllowed")(
    function* (
      projectId: ProjectId,
      mapping: DeployProjectMapping,
      account: DeployAccount,
      action: string,
    ) {
      if (!(yield* isThreadScopedScratchMapping(projectId, mapping, account))) return;
      return yield* fail(
        "not-mapped",
        `No project threads each deploy to their own app, so ${action} belongs to a thread. Move the thread to a project to manage its target here.`,
      );
    },
  );

  const threadTargetFor = Effect.fn("DeployService.threadTarget")(function* (
    projectId: ProjectId,
    accountId: string,
    threadId: ThreadId,
    title: string,
    providerTargets: ReadonlyArray<string>,
    requested?: string,
  ) {
    const existing = yield* store.getThreadTarget(accountId, threadId);
    if (existing !== null) {
      if (requested !== undefined && requested !== existing)
        return yield* fail(
          "not-mapped",
          "This thread already deploys to " + existing + ". Use a new thread for another app.",
        );
      return existing;
    }
    if (
      requested !== undefined &&
      (requested === "scratch" || !/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(requested))
    ) {
      return yield* fail(
        "not-mapped",
        "Choose a name other than scratch using 1–48 lowercase letters, digits or internal hyphens.",
      );
    }
    const taken = new Set(providerTargets);
    for (const mapping of yield* store.listMappings) {
      if (mapping.accountId === accountId && mapping.projectId !== projectId)
        taken.add(mapping.targetId);
    }
    for (const name of yield* store.listThreadTargets(accountId)) taken.add(name);
    if (requested === undefined) return threadAppName(title, threadId, taken);
    if (taken.has(requested))
      return yield* fail("not-mapped", "That app name is in use. Choose a different name.");
    return requested;
  });

  /** Resolves a project mapping, giving each No project thread on Docker/p0server its own app. */
  const resolveMappingFor = Effect.fn("DeployService.resolveMappingFor")(function* (
    projectId: ProjectId,
    identity: {
      readonly appName?: string;
      readonly threadId?: ThreadId;
      readonly sourceThreadId?: ThreadId;
    },
    requireEnabled = true,
  ) {
    const resolved = yield* requireMapping(projectId, requireEnabled);
    const { mapping, account, ref, provider } = resolved;
    if (!(yield* isThreadScopedScratchMapping(projectId, mapping, account))) {
      if (identity.appName !== undefined)
        return yield* fail(
          "not-mapped",
          "An app name can only be set for a No project Docker or p0server deployment.",
        );
      return { ...resolved, scratchThreadId: undefined };
    }
    const threadId = identity.sourceThreadId ?? identity.threadId;
    if (threadId === undefined) {
      return yield* fail(
        "not-mapped",
        "No project threads each deploy to their own app. Start the deploy from the thread that should deploy.",
      );
    }
    const thread = yield* workspace.thread(threadId);
    if (thread === null || thread.projectId !== projectId || !thread.worktreePath) {
      return yield* fail(
        "unknown-project",
        "This thread is not in the No project workspace that owns this deploy target.",
      );
    }
    const providerTargets = yield* provider.listProjects(ref).pipe(
      Effect.map((projects) => projects.map((project) => project.id)),
      Effect.mapError(providerFailed()),
    );
    const title =
      thread.title?.trim() ||
      thread.worktreePath?.split(/[\\/]/).findLast((part) => part !== "") ||
      "app";
    const targetId = yield* threadTargetFor(
      projectId,
      account.id,
      threadId,
      title,
      providerTargets,
      identity.appName,
    );
    return {
      ...resolved,
      scratchThreadId: threadId,
      mapping: { ...mapping, targetId, targetName: targetId },
    };
  });

  /**
   * The project's root (a thread's own worktree when the thread belongs to the project) and the
   * folder to deploy from, refusing one outside the root unless the caller allowed it.
   */
  const resolveSource = Effect.fn("DeployService.resolveSource")(function* (
    input: DeployStartInput,
    mapping: DeployProjectMapping,
  ) {
    const sourceThreadId = input.sourceThreadId ?? input.threadId;
    const thread = sourceThreadId === undefined ? null : yield* workspace.thread(sourceThreadId);
    const projectRoot =
      thread !== null && thread.projectId === input.projectId && thread.worktreePath !== null
        ? thread.worktreePath
        : yield* workspace.projectRoot(input.projectId);
    if (projectRoot === null) {
      return yield* fail("unknown-project", "This project's folder is not known on this server.");
    }
    const resolvedRoot = path.resolve(projectRoot);
    const requested = Object.hasOwn(input, "directory") ? input.directory : mapping.directory;
    const directory =
      requested === undefined ? resolvedRoot : path.resolve(resolvedRoot, requested);
    const realRoot = yield* realPathLoose(resolvedRoot);
    const realDirectory = yield* realPathLoose(directory);
    const outside = !isContained(resolvedRoot, directory) || !isContained(realRoot, realDirectory);
    const allowOutsideProject =
      Object.hasOwn(input, "allowOutsideProject") && input.allowOutsideProject === true;
    if (outside && !allowOutsideProject) {
      return yield* fail(
        "outside-project",
        `${directory} is outside the project folder. Allow deploying from outside the project to use it.`,
      );
    }
    return { projectRoot: realRoot, directory: realDirectory, thread };
  });

  const builtinSummaries: Effect.Effect<ReadonlyArray<DeployProviderSummary>> = Effect.forEach(
    builtins,
    ({ info, cli, availability, linkHint, agentDriver, retired, singleAccount }) =>
      Effect.gen(function* () {
        const unavailableReason = availability === undefined ? null : yield* availability;
        return {
          pluginId: info.id,
          label: info.label,
          icon: info.icon,
          running: unavailableReason === null,
          origin: "builtin" as const,
          ...(cli === undefined ? {} : { cliAuth: true }),
          ...(linkHint === undefined ? {} : { linkHint }),
          ...(unavailableReason === null ? {} : { unavailableReason }),
          ...(agentDriver === undefined ? {} : { agentDriver }),
          ...(retired === true ? { retired } : {}),
          ...(singleAccount === true ? { singleAccount } : {}),
          version: info.version,
          description: info.description,
          supportedOperations: info.supportedOperations,
          supportedTargetKinds: info.supportedTargetKinds,
          supportedSourceKinds: info.supportedSourceKinds,
        } satisfies DeployProviderSummary;
      }),
    { concurrency: "unbounded" },
  );

  const summarizePlugin = (
    entry: Effect.Success<typeof host.deployProviders>[number],
  ): DeployProviderSummary => ({
    pluginId: entry.manifest.id,
    label: entry.provider?.descriptor.label ?? entry.manifest.name,
    icon: entry.provider?.descriptor.icon ?? null,
    running: entry.provider !== null,
    origin: "plugin",
    ...(entry.manifest.id === DOCKER_DEPLOY_PROVIDER_ID ? { singleAccount: true } : {}),
    version: entry.manifest.version,
    description: entry.manifest.description,
    supportedOperations:
      entry.provider?.descriptor.supportedOperations ?? ALL_DEPLOY_PROVIDER_OPERATIONS,
    ...(entry.provider?.descriptor.supportedTargetKinds === undefined
      ? {}
      : { supportedTargetKinds: entry.provider.descriptor.supportedTargetKinds }),
    ...(entry.provider?.descriptor.supportedSourceKinds === undefined
      ? {}
      : { supportedSourceKinds: entry.provider.descriptor.supportedSourceKinds }),
    ...(entry.provider?.descriptor.link === undefined
      ? {}
      : { link: entry.provider.descriptor.link }),
  });

  const summarizeAccount = (
    account: DeployAccount,
    provider: StartedDeployProvider | null,
  ): Effect.Effect<DeployAccountSummary> =>
    (provider === null
      ? Effect.succeed(UNLINKED)
      : provider.status(refOf(account)).pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause(() =>
            Effect.succeed<DeployProviderStatus>({
              state: "error",
              accountLabel: null,
              message: "Could not reach the provider.",
            }),
          ),
        )
    ).pipe(
      Effect.map((status) => {
        const { cliSubject, ...details } = account;
        return {
          ...details,
          ...(cliSubject === undefined ? {} : { auth: "cli" as const }),
          status,
        };
      }),
    );

  const runDeploy = Effect.fn("DeployService.runDeploy")(function* (
    input: DeployStartInput,
    providerConfigHash?: string,
    resolvedSource?: { readonly projectRoot: string; readonly directory: string },
  ) {
    const { mapping, account, ref, provider, scratchThreadId } = yield* resolveMappingFor(
      input.projectId,
      input,
    );
    if (input.accountId !== account.id) {
      return yield* fail(
        "account-mismatch",
        "This project now deploys to a different account. Start the deploy again.",
      );
    }
    const { projectRoot, directory } = resolvedSource ?? (yield* resolveSource(input, mapping));
    const projectName = path.basename(
      (yield* workspace.projectRoot(input.projectId)) ?? projectRoot,
    );
    const environment = input.environment ?? mapping.defaultEnvironment;
    // Preflight and approval are read-only. Claim exactly the reviewed name just before dispatch.
    if (
      scratchThreadId !== undefined &&
      (yield* store.reserveThreadTarget(account.id, scratchThreadId, mapping.targetId)) !==
        mapping.targetId
    ) {
      return yield* fail(
        "not-mapped",
        "The app name was claimed by another deployment. Start the deploy again.",
      );
    }
    const result = yield* provider
      .deploy({
        account: ref,
        target: { kind: mapping.targetKind, id: mapping.targetId },
        environment,
        source: {
          kind: input.sourceKind,
          projectId: input.projectId,
          projectRoot,
          projectName,
          directory,
          ...(input.branch === undefined ? {} : { branch: input.branch }),
          ...(providerConfigHash === undefined ? {} : { providerConfigHash }),
        },
        ...(input.envVars === undefined ? {} : { envVars: input.envVars }),
        ...(input.storage === undefined ? {} : { storage: input.storage }),
      })
      .pipe(Effect.mapError(providerFailed()));
    const record: DeployRecord = {
      pluginId: account.pluginId,
      accountId: account.id,
      deploymentId: result.deploymentId,
      projectId: input.projectId,
      threadId: input.threadId ?? input.sourceThreadId ?? null,
      targetKind: mapping.targetKind,
      targetName: mapping.targetName,
      environment,
      branch: input.branch ?? null,
      url: result.url ?? null,
      state: "queued",
      createdAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* store.insertRecord(record);
    yield* Effect.logInfo("Deploy started", {
      plugin: record.pluginId,
      account: record.accountId,
      deploymentId: record.deploymentId,
      environment: record.environment,
    });
    return record;
  });

  /**
   * What the approval card shows, plus the p0deploy config digest it describes. Approving reloads
   * the config and refuses a different one, so a held thread cannot change hosts or forwards
   * between the card and the deploy.
   */
  const approvalSnapshot = Effect.fn("DeployService.approvalSnapshot")(function* (
    pluginId: string,
    directory: string,
  ) {
    if (pluginId === "claude-artifacts" || pluginId === "chatgpt-sites") {
      return {
        details: [
          `Runs a full-access ${pluginId === "claude-artifacts" ? "Claude" : "Codex"} agent thread in this project to publish static files.`,
        ],
        configHash: null,
      };
    }
    if (pluginId !== P0DEPLOY_PROVIDER_ID) {
      return { details: [] as ReadonlyArray<string>, configHash: null };
    }
    const configPath = path.join(directory, "p0deploy.json");
    const loaded = yield* P0Deploy.loadConfig(configPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new DeployError({
            reason: "provider-failed",
            message: `Could not read ${configPath}, so there is nothing to approve. Fix it and deploy again: ${cause.message}`,
          }),
      ),
    );
    const configHash = yield* p0deployConfigHash(loaded.config).pipe(
      Effect.provideService(Digest.Digest, digester),
      Effect.mapError(
        (cause) =>
          new DeployError({
            reason: "provider-failed",
            message: `Could not read ${configPath}, so there is nothing to approve. Fix it and deploy again: ${String(cause)}`,
          }),
      ),
    );
    const targets = loaded.config.targets;
    const list = <A>(values: ReadonlyArray<A>, format: (value: A) => string = String) =>
      [...new Set(values.map(format))].join(", ");
    const volumes = targets.flatMap((target) => target.volumes);
    const ports = targets.flatMap((target) => target.ports);
    const envFiles = targets.flatMap((target) =>
      target.envFile === undefined ? [] : [target.envFile],
    );
    const forwards = targets.flatMap((target) => target.forwardEnv);
    return {
      details: [
        `Hosts: ${list(targets, (target) => target.host)}`,
        ...(loaded.config.build.host === undefined
          ? []
          : [`Build host: ${loaded.config.build.host}`]),
        ...(volumes.length === 0 ? [] : [`Volumes: ${list(volumes)}`]),
        ...(ports.length === 0 ? [] : [`Ports: ${list(ports)}`]),
        ...(envFiles.length === 0 ? [] : [`Env files: ${list(envFiles)}`]),
        ...(forwards.length === 0 ? [] : [`Forwards: ${list(forwards)}`]),
      ],
      configHash,
    };
  });

  const hold = Effect.fn("DeployService.hold")(function* (
    input: DeployStartInput,
    threadId: ThreadId,
    mapping: DeployProjectMapping,
    account: DeployAccount,
    directory: string,
  ) {
    const snapshot = yield* approvalSnapshot(account.pluginId, directory);
    // Names only: every client reads the card, and a value can be a credential.
    const variables = Object.keys(input.envVars ?? {});
    const details = [
      ...snapshot.details,
      ...(input.storage === undefined ? [] : [`Persistent folders: ${input.storage.join(", ")}`]),
      ...(variables.length === 0 ? [] : [`Sets variables: ${variables.join(", ")}`]),
    ];
    const approval: DeployPendingApproval = {
      id: yield* random.uuidV4(),
      operation: "deploy",
      projectId: input.projectId,
      pluginId: account.pluginId,
      accountId: account.id,
      targetName: mapping.targetName,
      environment: input.environment ?? mapping.defaultEnvironment,
      branch: input.branch ?? null,
      directory,
      ...(details.length === 0 ? {} : { details }),
      ...(snapshot.configHash === null ? {} : { configHash: snapshot.configHash }),
      threadId,
      requestedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* store.insertApproval({ approval, request: input });
    return approval;
  });

  /** Holds a rollback for a person the same way a deploy is held. */
  const holdRollback = Effect.fn("DeployService.holdRollback")(function* (
    input: DeployProjectRollbackInput,
    threadId: ThreadId,
    mapping: DeployProjectMapping,
    account: DeployAccount,
  ) {
    // A p0deploy rollback starts containers from the folder's config as it is now, so the card
    // shows it and approving holds the rollback to it.
    const directory =
      account.pluginId === P0DEPLOY_PROVIDER_ID && input.deploymentId !== undefined
        ? (splitDeploymentId(input.deploymentId)?.directory ?? null)
        : null;
    const snapshot =
      directory === null ? null : yield* approvalSnapshot(account.pluginId, directory);
    const approval: DeployPendingApproval = {
      id: yield* random.uuidV4(),
      operation: "rollback",
      projectId: input.projectId,
      pluginId: account.pluginId,
      accountId: account.id,
      targetName: mapping.targetName,
      environment: mapping.defaultEnvironment,
      branch: null,
      directory,
      ...(snapshot === null ? {} : { details: snapshot.details }),
      ...(snapshot?.configHash == null ? {} : { configHash: snapshot.configHash }),
      threadId,
      requestedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* store.insertApproval({ approval, rollback: input });
    return approval;
  });

  const enableMatchingAccount = Effect.fn("DeployService.enableMatchingAccount")(function* (
    account: DeployAccount,
  ) {
    const current = yield* requireAnyAccount(account.id);
    if (current.enabled === false && isDeployAccountInProfile(current, yield* activeProfile)) {
      yield* store.updateAccount(current.id, { enabled: true });
    }
  });

  const findTwin = Effect.fn("DeployService.findTwin")(function* (
    provider: StartedDeployProvider,
    account: DeployAccount,
  ) {
    const status = yield* provider.status(refOf(account)).pipe(
      Effect.timeout("10 seconds"),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (status?.identity === undefined) return null;
    const candidates = (yield* store.listAccounts).filter(
      (candidate) =>
        candidate.id !== account.id &&
        candidate.pluginId === account.pluginId &&
        candidate.cliSubject === undefined &&
        (candidate.teamId === account.teamId ||
          (builtinFor(account.pluginId)?.agentDriver !== undefined && candidate.teamId === null)),
    );
    const matches = yield* Effect.forEach(
      candidates,
      (candidate) =>
        provider.status(refOf(candidate)).pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause(() => Effect.succeed(null)),
          Effect.map((current) => (current?.identity === status.identity ? candidate : null)),
        ),
      { concurrency: 4 },
    );
    return matches.find((candidate) => candidate !== null) ?? null;
  });

  const requireCli = Effect.fn("DeployService.requireCli")(function* (pluginId: string) {
    const cli = builtinFor(pluginId)?.cli;
    if (!cli)
      return yield* fail("unknown-provider", "This deploy provider does not support CLI sign-in.");
    return cli;
  });

  const requireCliAccount = Effect.fn("DeployService.requireCliAccount")(function* (input: {
    readonly pluginId: string;
    readonly accountId?: string;
  }) {
    if (input.accountId === undefined) return null;
    const account = yield* requireAnyAccount(input.accountId);
    if (account.pluginId !== input.pluginId || account.cliSubject === undefined) {
      return yield* fail(
        "unknown-account",
        "This account does not use this provider's CLI sign-in.",
      );
    }
    return account;
  });

  const linkCli = Effect.fn("DeployService.linkCli")(function* (input: DeployLinkRpcInput) {
    const cli = yield* requireCli(input.pluginId);
    const existing = yield* requireCliAccount(input);
    const current = yield* cli
      .session(existing === null ? undefined : refOf(existing))
      .pipe(Effect.mapError(providerFailed()));
    // Signing in to the same CLI user and team again reuses that account instead of adding a twin.
    const twin =
      existing === null
        ? ((yield* store.listAccounts).find(
            (account) =>
              account.pluginId === input.pluginId &&
              account.cliSubject === current.subject &&
              account.teamId === current.teamId,
          ) ?? null)
        : null;
    if (twin !== null) {
      yield* enableMatchingAccount(twin);
      return {
        accountId: twin.id,
        existing: true,
        result: {
          _tag: "linked" as const,
          accountLabel: current.label,
          ...(twin.teamId === null ? {} : { teamId: twin.teamId }),
        },
      };
    }
    const accountId = existing?.id ?? (yield* random.uuidV4());
    const teamId = existing === null ? current.teamId : existing.teamId;
    if (existing === null) {
      const profile = yield* activeProfile;
      yield* store.insertAccount({
        id: accountId,
        pluginId: input.pluginId,
        label: current.label,
        teamId,
        cliSubject: current.subject,
        profileIds: input.profileIds ?? (profile === null ? [] : [profile]),
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
    } else if (existing.enabled === false) {
      yield* store.updateAccount(accountId, { enabled: true });
    }
    return {
      accountId,
      result: {
        _tag: "linked" as const,
        accountLabel: current.label,
        ...(teamId === null ? {} : { teamId }),
      },
    };
  });

  const requireRecord = Effect.fn("DeployService.requireRecord")(function* (
    accountId: string,
    deploymentId: string,
    projectId?: ProjectId,
  ) {
    const record = yield* store.getRecord(accountId, deploymentId);
    if (record === null) {
      return yield* fail(
        "provider-failed",
        "Unknown deployment. Refresh the page and try the newest one.",
      );
    }
    if (projectId !== undefined && record.projectId !== projectId) {
      return yield* fail("provider-failed", "This deployment belongs to another project.");
    }
    return record;
  });

  const runRollback = Effect.fn("DeployService.runRollback")(function* (
    input: DeployProjectRollbackInput,
    providerConfigHash?: string,
  ) {
    const { mapping, account, ref, provider } = yield* resolveMappingFor(
      input.projectId,
      input.threadId === undefined ? {} : { threadId: input.threadId },
    );
    const result = yield* provider
      .rollback({
        account: ref,
        target: { kind: mapping.targetKind, id: mapping.targetId },
        ...(input.deploymentId === undefined ? {} : { deploymentId: input.deploymentId }),
        ...(providerConfigHash === undefined ? {} : { providerConfigHash }),
      })
      .pipe(Effect.mapError(providerFailed()));
    // The restored deployment becomes the newest record, so the project shows what is live now
    // rather than the deployment the rollback replaced.
    // The rollback already happened, so a failure to record it must not report it as failed.
    yield* Effect.gen(function* () {
      const previous = yield* store.getRecord(account.id, result.deploymentId);
      // Some providers finish a rollback before answering; the overview should not say Queued.
      const state = yield* provider
        .deploymentStatus({ account: ref, deploymentId: result.deploymentId })
        .pipe(
          Effect.map((status) => status.state),
          Effect.orElseSucceed(() => "queued" as const),
        );
      yield* store.insertRecord({
        pluginId: account.pluginId,
        accountId: account.id,
        deploymentId: result.deploymentId,
        projectId: input.projectId,
        threadId: input.threadId ?? previous?.threadId ?? null,
        targetKind: mapping.targetKind,
        targetName: mapping.targetName,
        environment: previous?.environment ?? mapping.defaultEnvironment,
        branch: previous?.branch ?? null,
        url: result.url ?? previous?.url ?? null,
        state,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not record the rollback", { error: error.message }),
      ),
    );
    return result;
  });

  const overview = Effect.fn("DeployService.overview")(function* (includeOtherProfiles: boolean) {
    const [activeProfileId, entries, all] = yield* Effect.all(
      [activeProfile, pluginProviders, store.listAccounts],
      { concurrency: "unbounded" },
    );
    const visible = all.filter((account) => isDeployAccountInProfile(account, activeProfileId));
    const summarize = (list: ReadonlyArray<DeployAccount>) =>
      Effect.forEach(
        list,
        (account) =>
          runningProvider(account.pluginId).pipe(
            Effect.flatMap((provider) => summarizeAccount(account, provider)),
          ),
        { concurrency: "unbounded" },
      );
    const hidden = all.filter((account) => !isDeployAccountInProfile(account, activeProfileId));
    // A plain overview only counts accounts other profiles use. Their identities and live status
    // ride along only when the caller asks to manage them (includeOtherProfiles).
    const [accounts, otherProfileAccounts, builtinList, allMappings, allRecords, allApprovals] =
      yield* Effect.all(
        [
          summarize(visible),
          includeOtherProfiles ? summarize(hidden) : Effect.succeed([]),
          builtinSummaries,
          store.listMappings,
          store.listRecords,
          store.listApprovals,
        ],
        { concurrency: "unbounded" },
      );
    const shown = new Set(visible.map((account) => account.id));
    const mappings: Record<string, DeployProjectMapping> = {};
    for (const mapping of allMappings) {
      if (shown.has(mapping.accountId)) mappings[mapping.projectId] = mapping;
    }
    return {
      activeProfileId,
      providers: [...builtinList, ...entries.map(summarizePlugin)],
      accounts,
      mappings,
      deployments: allRecords.filter((record) => shown.has(record.accountId)),
      approvals: allApprovals.filter((approval) => shown.has(approval.accountId)),
      ...(otherProfileAccounts.length === 0 ? {} : { otherProfileAccounts }),
      ...(hidden.length === 0 ? {} : { otherProfileAccountCount: hidden.length }),
    };
  });

  const p0serverApp = Effect.fn("DeployService.p0serverApp")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const { mapping, account, ref } = yield* requireMapping(projectId);
    if (account.pluginId !== P0SERVER_PROVIDER_ID || mapping.targetKind !== "docker-app") {
      return yield* fail("unknown-provider", "This operation requires a p0server app.");
    }
    const thread = yield* workspace.thread(threadId);
    if (thread === null || thread.projectId !== projectId)
      return yield* fail("unknown-project", "This thread does not belong to this project.");
    const app = (yield* isThreadScopedScratchMapping(projectId, mapping, account))
      ? yield* store.getThreadTarget(mapping.accountId, threadId)
      : mapping.targetId;
    if (!app) return yield* fail("not-mapped", "This thread has no deploy target yet.");
    return { builtin: builtinFor(account.pluginId), ref, app, thread, mapping, account };
  });

  const domainTarget = Effect.fn("DeployService.domainTarget")(function* (
    projectId: ProjectId,
    threadId: ThreadId | undefined,
    requireEnabled: boolean,
  ) {
    const { mapping, account, ref, provider } = yield* requireMapping(projectId, requireEnabled);
    let targetId = mapping.targetId;
    if (yield* isThreadScopedScratchMapping(projectId, mapping, account)) {
      if (threadId === undefined)
        return yield* fail(
          "not-mapped",
          "Open the thread that owns the app to manage its domains.",
        );
      const thread = yield* workspace.thread(threadId);
      if (thread === null || thread.projectId !== projectId)
        return yield* fail("unknown-project", "This thread does not belong to this workspace.");
      const app = yield* store.getThreadTarget(mapping.accountId, threadId);
      if (app === null) return yield* fail("not-mapped", "This thread has no deploy target yet.");
      targetId = app;
    }
    return {
      account,
      ref,
      provider,
      target: { kind: mapping.targetKind, id: targetId },
      environment: mapping.defaultEnvironment,
    };
  });

  return DeployService.of({
    cliStatus: Effect.fn("DeployService.cliStatus")(function* (pluginId, accountId) {
      const cli = yield* requireCli(pluginId);
      const account = yield* requireCliAccount({
        pluginId,
        ...(accountId === undefined ? {} : { accountId }),
      });
      return yield* cli.status(account?.cliSubject);
    }),
    cliInstall: Effect.fn("DeployService.cliInstall")(function* (pluginId) {
      const cli = yield* requireCli(pluginId);
      yield* cli.install().pipe(Effect.mapError(providerFailed()));
      return yield* cli.status();
    }),
    cliLogin: (input) =>
      Stream.callback<DeployCliLoginEvent, DeployError>((events) =>
        Effect.gen(function* () {
          yield* Queue.offer(events, { state: "waiting" });
          const cli = yield* requireCli(input.pluginId);
          yield* requireCliAccount(input);
          yield* cli
            .login((authorizationUrl) => {
              Queue.offerUnsafe(events, { state: "waiting", authorizationUrl });
            })
            .pipe(Effect.mapError(providerFailed()));
          const { accountId, result, existing } = yield* accountLinks.withPermit(linkCli(input));
          yield* Queue.offer(events, {
            state: "linked",
            accountId,
            accountLabel: result.accountLabel,
            ...(existing ? { existing } : {}),
          });
        }).pipe(
          Effect.tap(() => Queue.end(events)),
          Effect.asVoid,
        ),
      ),
    overview: overview(false),
    overviewWithOtherProfiles: overview(true),
    link: Effect.fn("DeployService.link")(function* (input) {
      if (input.auth === "cli") return yield* linkCli(input);
      const provider = yield* requireProvider(input.pluginId);
      let account: DeployAccount;
      let created = false;
      if (input.accountId !== undefined) {
        account = yield* requireAnyAccount(input.accountId);
        if (account.cliSubject !== undefined) {
          return yield* fail(
            "provider-failed",
            "Sign in with the provider CLI to reconnect this account.",
          );
        }
        if (account.pluginId !== input.pluginId) {
          return yield* fail("unknown-account", "This account belongs to another provider.");
        }
      } else {
        if (builtinFor(input.pluginId)?.retired === true) {
          return yield* fail(
            "unknown-provider",
            `${builtinFor(input.pluginId)?.info.label ?? input.pluginId} is no longer offered as a deploy target. Accounts linked before keep working.`,
          );
        }
        // One Docker Engine per machine, so a second Docker account would only duplicate targets.
        if (
          builtinFor(input.pluginId)?.singleAccount === true ||
          input.pluginId === DOCKER_DEPLOY_PROVIDER_ID
        ) {
          const existing = (yield* store.listAccounts).find(
            (candidate) => candidate.pluginId === input.pluginId,
          );
          if (existing !== undefined) {
            if (input.pluginId === DOCKER_DEPLOY_PROVIDER_ID) yield* requireAccount(existing.id);
            const result = yield* provider
              .link({ account: refOf(existing) })
              .pipe(Effect.mapError(providerFailed()));
            if (result._tag === "linked") yield* enableMatchingAccount(existing);
            return { accountId: existing.id, result, existing: true };
          }
        }
        const activeProfileId = yield* activeProfile;
        account = {
          id: yield* random.uuidV4(),
          pluginId: input.pluginId,
          label: input.label ?? null,
          teamId: input.teamId ?? null,
          profileIds: input.profileIds ?? (activeProfileId === null ? [] : [activeProfileId]),
          createdAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* store.insertAccount(account);
        created = true;
      }
      const result = yield* provider
        .link({
          account: {
            ...refOf(account),
            ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
          },
          ...(input.token === undefined ? {} : { token: input.token }),
        })
        .pipe(
          Effect.mapError(providerFailed(input.token)),
          // A new account the provider refused is not kept.
          Effect.tapError(() => (created ? store.deleteAccount(account.id) : Effect.void)),
        );
      const previousLabel = account.label;
      const previousTeamId = account.teamId;
      if (result._tag === "linked") {
        const label = input.label ?? account.label;
        const teamId = result.teamId ?? input.teamId ?? account.teamId;
        yield* store.updateAccount(account.id, { label, teamId });
        account = { ...account, label, teamId };
      }
      // Every provider that reports an identity dedupes the same way; findTwin no-ops without one.
      if (result._tag === "linked") {
        const twin = yield* findTwin(provider, account);
        if (twin !== null && !created && builtinFor(account.pluginId)?.agentDriver !== undefined) {
          // Agent publishing stores nothing on link, so refusing is a clean undo: restore the
          // clicked account's pin and label. Credential providers cannot undo (the fresh token
          // already replaced the old one), so they merge onto the twin below instead.
          yield* store.updateAccount(account.id, { label: previousLabel, teamId: previousTeamId });
          return yield* fail(
            "provider-failed",
            "This sign-in is already linked as another deploy account. Reconnect that account instead, or remove it first.",
          );
        }
        if (twin !== null) {
          if (builtinFor(account.pluginId)?.agentDriver !== undefined && twin.teamId === null) {
            yield* store.updateAccount(twin.id, { teamId: account.teamId });
          }
          // Move the fresh sign-in onto the account already linked, then drop the duplicate.
          // A just-created record has nothing to lose; an existing account keeps its record
          // (and its fresh sign-in) when moving the sign-in onto the twin fails.
          const dropClicked = created
            ? provider
                .unlink(refOf(account))
                .pipe(Effect.ignore, Effect.andThen(store.deleteAccount(account.id)))
            : Effect.void;
          let returned = result;
          if (
            input.token !== undefined ||
            builtinFor(account.pluginId)?.agentDriver === undefined
          ) {
            const refreshed = yield* provider
              .link({
                account: refOf(twin),
                ...(input.token === undefined ? {} : { token: input.token }),
              })
              .pipe(
                Effect.mapError(providerFailed(input.token)),
                Effect.tapError(() => dropClicked),
              );
            if (refreshed._tag !== "linked") {
              yield* dropClicked;
              return yield* fail(
                "provider-failed",
                "This account needs additional sign-in. Reconnect it from its existing account in Deploy settings.",
              );
            }
            returned = refreshed;
          }
          if (!created) yield* store.repointAccount(account.id, twin.id);
          yield* provider.unlink(refOf(account)).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not clear a duplicate deploy account's storage", {
                provider: account.pluginId,
              }),
            ),
          );
          yield* store.deleteAccount(account.id);
          yield* enableMatchingAccount(twin);
          return { accountId: twin.id, result: returned, existing: true };
        }
      }
      // Signing in again re-enables the account, without re-tagging it into the active profile.
      if (!created && result._tag === "linked") {
        const current = yield* store.getAccount(account.id);
        if (current?.enabled === false) yield* store.updateAccount(account.id, { enabled: true });
      }
      return { accountId: account.id, result };
    }, accountLinks.withPermit),
    // Settings can sign out of, rename or re-tag an account another profile shows, so an account
    // never gets stuck out of reach.
    unlink: Effect.fn("DeployService.unlink")(function* (accountId) {
      const account = yield* requireAnyAccount(accountId);
      const known =
        builtinFor(account.pluginId) !== undefined ||
        (yield* pluginProviders).some((candidate) => candidate.manifest.id === account.pluginId);
      // A removed plugin took its storage with it; only the record is left to forget.
      if (known && account.cliSubject === undefined) {
        const provider = yield* requireProvider(account.pluginId);
        yield* provider.unlink(refOf(account)).pipe(Effect.mapError(providerFailed()));
      }
      yield* store.deleteAccount(account.id);
    }),
    updateAccount: Effect.fn("DeployService.updateAccount")(function* (input) {
      const account = yield* requireAnyAccount(input.accountId);
      yield* store.updateAccount(account.id, {
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.profileIds === undefined ? {} : { profileIds: input.profileIds }),
      });
    }),
    listProjects: Effect.fn("DeployService.listProjects")(function* (accountId) {
      const { ref, provider } = yield* requireAccountProvider(accountId);
      return yield* provider.listProjects(ref).pipe(Effect.mapError(providerFailed()));
    }),
    mapProject: Effect.fn("DeployService.mapProject")(function* (input) {
      const existing = yield* store.getMapping(input.projectId);
      // Another profile's mapping stays out of reach, even to clear.
      if (existing !== null) yield* requireAccount(existing.accountId);
      if (input.mapping === null) {
        yield* store.deleteMapping(input.projectId);
        return;
      }
      yield* requireAccountProvider(input.mapping.accountId);
      yield* store.setMapping({ projectId: input.projectId, ...input.mapping });
    }),
    discover: Effect.fn("DeployService.discover")(function* (projectId) {
      const root = yield* workspace.projectRoot(projectId);
      if (root === null)
        return yield* fail("unknown-project", "This project is not on this server.");
      const hints = yield* readLocalProjectHints(root).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const activeProfileId = yield* activeProfile;
      const accounts = (yield* store.listAccounts).filter(
        (account) =>
          DEPLOY_DISCOVERY_PROVIDER_IDS.includes(account.pluginId) &&
          account.enabled !== false &&
          isDeployAccountInProfile(account, activeProfileId),
      );
      const results = yield* Effect.forEach(
        accounts,
        (account) =>
          Effect.gen(function* () {
            const provider = yield* runningProvider(account.pluginId);
            if (provider === null) return { targets: [], failure: null };
            const listed = yield* provider.listProjects(refOf(account)).pipe(Effect.result);
            if (listed._tag === "Failure")
              return {
                targets: [],
                failure: { accountId: account.id, message: listed.failure.message },
              };
            const targets = listed.success.flatMap((project): Array<DeployDiscoveredTarget> => {
              const match = matchProject(project, hints);
              return match === null
                ? []
                : [{ accountId: account.id, pluginId: account.pluginId, project, match }];
            });
            return { targets, failure: null };
          }),
        { concurrency: "unbounded" },
      );
      return {
        targets: results
          .flatMap((result) => result.targets)
          .toSorted((left, right) => compareMatches(left.match, right.match)),
        failures: results.flatMap((result) => (result.failure === null ? [] : [result.failure])),
      };
    }),
    linkExisting: Effect.fn("DeployService.linkExisting")(function* (input) {
      const { account, ref, provider } = yield* requireAccountProvider(input.accountId);
      if (
        (yield* isScratchProject(input.projectId)) &&
        (account.pluginId === DOCKER_DEPLOY_PROVIDER_ID ||
          account.pluginId === P0SERVER_PROVIDER_ID)
      ) {
        return yield* fail(
          "not-mapped",
          "No project threads each deploy to their own app. Move the thread to a project to link an existing app here.",
        );
      }
      const existing = yield* store.getMapping(input.projectId);
      if (existing !== null && (yield* store.getAccount(existing.accountId)) !== null) {
        // Another profile's mapping stays out of reach.
        yield* requireAccount(existing.accountId);
        if (existing.accountId === account.id && existing.targetId === input.targetId)
          return existing;
        return yield* fail(
          "account-mismatch",
          `This project already deploys to ${existing.targetName}. Choose No target in Project settings → Deploy first to change it.`,
        );
      }
      const projects = yield* provider.listProjects(ref).pipe(Effect.mapError(providerFailed()));
      const project = projects.find((candidate) => candidate.id === input.targetId);
      if (project === undefined || project.createsNew === true) {
        return yield* fail(
          "account-mismatch",
          "This account has no existing app with that id. Refresh the list and pick one it shows.",
        );
      }
      const mapping: DeployProjectMapping = {
        projectId: input.projectId,
        accountId: account.id,
        targetKind: project.kind,
        targetId: project.id,
        targetName: project.name,
        defaultEnvironment:
          input.defaultEnvironment ?? (project.kind === "docker-app" ? "production" : "preview"),
      };
      yield* store.setMapping(mapping);
      return mapping;
    }),
    start: Effect.fn("DeployService.start")(function* (input) {
      // Refuse early, so an approval never asks about a deploy that cannot run.
      const { mapping, account, scratchThreadId } = yield* resolveMappingFor(
        input.projectId,
        input,
      );
      if (input.accountId !== account.id) {
        return yield* fail(
          "account-mismatch",
          "This project deploys to a different account than the one asked for.",
        );
      }
      if (
        input.storage !== undefined &&
        (account.pluginId !== P0SERVER_PROVIDER_ID || input.sourceKind !== "local-build")
      ) {
        return yield* fail("provider-failed", "Persistent folders require a p0server local build.");
      }
      const { directory, thread } = yield* resolveSource(input, mapping);
      if (input.threadId !== undefined && threadNeedsApproval(thread)) {
        return {
          _tag: "approval-required" as const,
          approval: yield* hold(
            scratchThreadId === undefined ? input : { ...input, appName: mapping.targetId },
            input.threadId,
            mapping,
            account,
            directory,
          ),
        };
      }
      return { _tag: "started" as const, deployment: yield* runDeploy(input) };
    }),
    decideApproval: Effect.fn("DeployService.decideApproval")(function* (input) {
      const held = yield* store.getApproval(input.approvalId);
      if (held === null) {
        return yield* fail("unknown-approval", "This deploy request was already answered.");
      }
      if (input.approve) yield* requireAccountProvider(held.approval.accountId);
      else yield* requireAccount(held.approval.accountId);
      if (!(yield* store.deleteApproval(input.approvalId))) {
        return yield* fail("unknown-approval", "This deploy request was already answered.");
      }
      if (!input.approve) return null;
      if ("storagePath" in held || held.approval.operation === "add-storage") {
        const { approval } = held;
        const { builtin, ref, app } = yield* p0serverApp(approval.projectId, approval.threadId);
        if (
          !("storagePath" in held) ||
          approval.operation !== "add-storage" ||
          approval.pluginId !== P0SERVER_PROVIDER_ID ||
          approval.directory !== held.storagePath ||
          approval.accountId !== ref.accountId ||
          approval.targetName !== app ||
          !builtin?.addStorage
        ) {
          return yield* fail("not-mapped", "The storage target changed. Request storage again.");
        }
        yield* builtin
          .addStorage(ref, app, held.storagePath)
          .pipe(Effect.mapError(providerFailed()));
        return null;
      }
      if ("rollback" in held) {
        const { configHash, pluginId } = held.approval;
        if (pluginId === P0DEPLOY_PROVIDER_ID && configHash === undefined) {
          // Requested before the card showed what the rollback would start.
          return yield* fail(
            "provider-failed",
            "This request does not show the p0deploy config it would use. Ask for the rollback again.",
          );
        }
        return yield* runRollback(held.rollback, configHash);
      }
      if (held.approval.configHash !== undefined) {
        const savedDirectory = held.approval.directory;
        const { mapping, account } = yield* resolveMappingFor(held.request.projectId, held.request);
        if (account.id !== held.approval.accountId) {
          return yield* fail(
            "account-mismatch",
            "This project now deploys to a different account. Start the deploy again.",
          );
        }
        if (savedDirectory === null) {
          return yield* fail("provider-failed", "This deploy has no folder to re-check.");
        }
        const source = yield* resolveSource(held.request, mapping);
        if (source.directory !== savedDirectory) {
          // A symlink, worktree or mapping now points somewhere else; review the new folder.
          return yield* hold(
            held.request,
            held.approval.threadId,
            mapping,
            account,
            source.directory,
          );
        }
        const snapshot = yield* approvalSnapshot(account.pluginId, source.directory).pipe(
          Effect.option,
        );
        if (Option.isNone(snapshot)) {
          return yield* fail(
            "provider-failed",
            "The deploy config changed and cannot be read. Fix it and start the deploy again.",
          );
        }
        if (snapshot.value.configHash !== held.approval.configHash) {
          // The card described an older config; replace it with a fresh request to review.
          return yield* hold(
            held.request,
            held.approval.threadId,
            mapping,
            account,
            source.directory,
          );
        }
        // Use the folder this approval checked, never a path a symlink may have moved since.
        return yield* runDeploy(held.request, held.approval.configHash, {
          projectRoot: source.projectRoot,
          directory: source.directory,
        });
      }
      return yield* runDeploy(held.request);
    }),
    status: Effect.fn("DeployService.status")(function* (input) {
      const { ref, provider } = yield* requireAccountProvider(input.accountId, false);
      yield* requireRecord(input.accountId, input.deploymentId);
      const status = yield* provider
        .deploymentStatus({ account: ref, deploymentId: input.deploymentId })
        .pipe(Effect.mapError(providerFailed()));
      yield* store.updateRecord(
        input.accountId,
        input.deploymentId,
        status.state,
        status.url ?? null,
      );
      return status;
    }),
    logs: (input) =>
      Stream.unwrap(
        requireAccountProvider(input.accountId, false).pipe(
          Effect.tap(() => requireRecord(input.accountId, input.deploymentId)),
          Effect.map(({ ref, provider }) =>
            provider
              .logs({
                account: ref,
                deploymentId: input.deploymentId,
                ...(input.follow === undefined ? {} : { follow: input.follow }),
              })
              .pipe(Stream.mapError(providerFailed())),
          ),
        ),
      ),
    rollback: Effect.fn("DeployService.rollback")(function* (input) {
      const { mapping, account } = yield* resolveMappingFor(
        input.projectId,
        input.threadId === undefined ? {} : { threadId: input.threadId },
      );
      const threadScoped = yield* isThreadScopedScratchMapping(input.projectId, mapping, account);
      if (input.deploymentId !== undefined) {
        const record = yield* requireRecord(account.id, input.deploymentId, input.projectId);
        if (threadScoped && record.threadId !== input.threadId) {
          return yield* fail("not-mapped", "This deployment belongs to another No project thread.");
        }
      }
      if (input.threadId !== undefined) {
        const thread = yield* workspace.thread(input.threadId);
        if (threadNeedsApproval(thread)) {
          const approval = yield* holdRollback(input, input.threadId, mapping, account);
          return yield* fail(
            "approval-required",
            `This thread does not have Full access, so the rollback waits for approval in ${threadScoped ? "Settings → Deploy" : "Project settings → Deploy"} (${approval.id}).`,
          );
        }
      }
      return yield* runRollback(input);
    }),
    domains: Effect.fn("DeployService.domains")(function* (projectId, threadId) {
      const { provider, ref, target, environment } = yield* domainTarget(
        projectId,
        threadId,
        false,
      );
      return yield* provider
        .listDomains({ account: ref, target, projectId, environment })
        .pipe(Effect.mapError(providerFailed()));
    }),
    changeDomain: Effect.fn("DeployService.changeDomain")(function* (input) {
      const { account, ref, target } = yield* domainTarget(input.projectId, input.threadId, true);
      const changeDomain = builtinFor(account.pluginId)?.changeDomain;
      if (changeDomain === undefined) {
        return yield* fail(
          "unknown-provider",
          "p0code can only change custom domains on p0server. Change this one in the provider's own dashboard.",
        );
      }
      return yield* changeDomain(ref, target.id, input.change).pipe(
        Effect.mapError(providerFailed()),
      );
    }),
    addStorage: Effect.fn("DeployService.addStorage")(function* (input) {
      const { builtin, ref, app, thread, mapping, account } = yield* p0serverApp(
        input.projectId,
        input.threadId,
      );
      if (!builtin?.addStorage)
        return yield* fail("unknown-provider", "Persistent folders require a p0server app.");
      if (input.app !== app)
        return yield* fail(
          "not-mapped",
          "This app does not match the thread’s deploy target. Check deploy_status.",
        );
      if (input.requireApproval || threadNeedsApproval(thread)) {
        return yield* storageRequests.withPermit(
          Effect.gen(function* () {
            const existing = (yield* store.listApprovals).find(
              (request) =>
                request.operation === "add-storage" &&
                request.projectId === input.projectId &&
                request.threadId === input.threadId &&
                request.accountId === account.id &&
                request.targetName === app &&
                request.directory === input.path,
            );
            if (existing) return { approvalId: existing.id };
            const approval: DeployPendingApproval = {
              id: yield* random.uuidV4(),
              operation: "add-storage",
              projectId: input.projectId,
              threadId: input.threadId,
              pluginId: account.pluginId,
              accountId: account.id,
              targetName: app,
              environment: mapping.defaultEnvironment,
              directory: input.path,
              branch: null,
              requestedAt: DateTime.formatIso(yield* DateTime.now),
            };
            yield* store.insertApproval({ approval, storagePath: input.path });
            return { approvalId: approval.id };
          }),
        );
      }
      return yield* builtin
        .addStorage(ref, app, input.path)
        .pipe(Effect.mapError(providerFailed()));
    }),
    ports: Effect.fn("DeployService.ports")(function* ({
      projectId,
      threadId,
      change,
      allowGrant,
    }) {
      const { builtin, ref, app, thread } = yield* p0serverApp(projectId, threadId);
      if (!builtin?.ports)
        return yield* fail("unknown-provider", "Public TCP ports require a p0server app.");
      return yield* builtin
        .ports(ref.accountId, app, change, allowGrant && !threadNeedsApproval(thread))
        .pipe(Effect.mapError(providerFailed()));
    }),
    projectRoot: workspace.projectRoot,
    getThreadTarget: store.getThreadTarget,
    isScratchProject,
    serverHosts: Effect.gen(function* () {
      const activeProfileId = yield* activeProfile;
      const accounts = (yield* store.listAccounts).filter(
        (account) =>
          account.enabled !== false &&
          isDeployAccountInProfile(account, activeProfileId) &&
          builtinFor(account.pluginId)?.serverUpdates !== undefined,
      );
      const hosts = yield* Effect.forEach(
        accounts,
        (account) =>
          builtinFor(account.pluginId)!
            .serverUpdates!.status(refOf(account))
            .pipe(
              Effect.map((status): DeployServerHost => ({
                accountId: account.id,
                label: account.label ?? status.host,
                ...status,
              })),
              // An account whose credential is gone has nothing to update.
              Effect.option,
            ),
        { concurrency: "unbounded" },
      );
      return hosts.flatMap((host) => (Option.isSome(host) ? [host.value] : []));
    }),
    updateServerHost: Effect.fn("DeployService.updateServerHost")(function* (input) {
      const { account, ref } = yield* requireAccountProvider(input.accountId);
      const updates = builtinFor(account.pluginId)?.serverUpdates;
      if (updates === undefined) {
        return yield* fail(
          "unknown-provider",
          "This deploy account cannot be updated from p0code.",
        );
      }
      // A managed policy that stops p0code updates stops its deploy servers too.
      const policy = settings.managedPolicy;
      const refusal =
        policy?.limits?.updates?.mode === "off"
          ? managedUpdatesMessage(policy.organization)
          : policy?.limits?.updates?.allowNightly === false &&
              cliReleaseChannelOf(input.version) !== "stable"
            ? managedNightlyDeniedMessage(policy.organization)
            : undefined;
      if (refusal !== undefined) return yield* fail("managed-policy", refusal);
      const result = yield* updates
        .update(ref, input.version)
        .pipe(Effect.mapError(providerFailed()));
      yield* Effect.logInfo("Deploy server updated", {
        account: account.id,
        version: result.version,
        status: result.status,
      });
      return result;
    }),
    usesDocker: Effect.fn("DeployService.usesDocker")(function* (...refs) {
      const accounts = yield* store.listAccounts;
      for (const ref of refs) {
        const accountId =
          "accountId" in ref
            ? ref.accountId
            : "projectId" in ref
              ? (yield* store.getMapping(ref.projectId))?.accountId
              : (yield* store.getApproval(ref.approvalId))?.approval.accountId;
        const account = accounts.find((candidate) => candidate.id === accountId);
        // p0server controls Docker on another machine, so it needs the same permission.
        if (
          account?.pluginId === DOCKER_DEPLOY_PROVIDER_ID ||
          account?.pluginId === P0SERVER_PROVIDER_ID
        ) {
          return true;
        }
      }
      return false;
    }),
    setEnv: Effect.fn("DeployService.setEnv")(function* (input) {
      const resolved = yield* requireMapping(input.projectId);
      yield* requireThreadScopedAllowed(
        input.projectId,
        resolved.mapping,
        resolved.account,
        "setting its variables",
      );
      const { mapping, ref, provider } = resolved;
      const isSecret = Object.hasOwn(input, "secret") && input.secret === true;
      yield* provider
        .setEnv({
          account: ref,
          target: { kind: mapping.targetKind, id: mapping.targetId },
          environment: input.environment,
          vars: input.vars,
          secret: isSecret,
          remove: input.remove ?? [],
        })
        .pipe(
          Effect.mapError(providerFailed(undefined, isSecret ? Object.values(input.vars) : [])),
        );
    }),
  });
});

export const layer = Layer.effect(DeployService, make);

/** Threads from orchestration's thread shells, project folders from the project service. */
export const layerWorkspace = Layer.effect(
  DeployWorkspace,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectService;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    return DeployWorkspace.of({
      thread: Effect.fn("DeployWorkspace.thread")((threadId) =>
        orchestrator.getThreadShell(threadId).pipe(
          Effect.map((shell) =>
            shell === null
              ? null
              : {
                  runtimeMode: shell.runtimeMode,
                  interactionMode: shell.interactionMode,
                  projectId: shell.projectId,
                  worktreePath: shell.worktreePath,
                  title: shell.title,
                },
          ),
          Effect.orElseSucceed(() => null),
        ),
      ),
      projectRoot: Effect.fn("DeployWorkspace.projectRoot")((projectId) =>
        projects.getById(projectId).pipe(
          Effect.map(
            Option.match({ onNone: () => null, onSome: (project) => project.workspaceRoot }),
          ),
          Effect.orElseSucceed(() => null),
        ),
      ),
      isScratchProject: folders.isScratchProject,
    });
  }),
);
