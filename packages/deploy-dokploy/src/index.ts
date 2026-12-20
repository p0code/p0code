// @effect-diagnostics nodeBuiltinImport:off -- Secret-store names must be bounded and cannot contain URL or filesystem separators.
import * as NodeCrypto from "node:crypto";

import {
  checkDeployProvider,
  defineDeployProvider,
  PluginContext,
  PluginError,
  type DeployAccountRef,
  type DeployProvider,
  type DeployProviderDescriptor,
  type DeployProviderStorage,
} from "@t3tools/plugin-api";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { makeClient, UploadUncertainError, validateOrigin } from "./client.ts";
import { packProject } from "./pack.ts";

// Original neutral container icon; no Dokploy trademark artwork is bundled.
const icon = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="2" y="7" width="28" height="22" rx="4" fill="#5865f2"/><path d="M9 13v10m7-10v10m7-10v10M11 7V3h10v4" fill="none" stroke="white" stroke-width="2"/></svg>')}`;

const descriptor: DeployProviderDescriptor = {
  id: "dokploy",
  label: "Dokploy",
  icon,
  supportedOperations: [
    "link",
    "unlink",
    "status",
    "list-projects",
    "deploy",
    "deployment-status",
    "logs",
    "list-domains",
  ],
  supportedTargetKinds: [],
  supportedSourceKinds: ["local-build"],
  link: {
    accountIdLabel: "Dokploy URL",
    accountIdPlaceholder: "https://dokploy.example.com",
    tokenLabel: "API key",
    hint: "Enter your Dokploy URL and an API key from Settings → API / Profile. Uploads use Dokploy's drop deployment API; update older Dokploy servers first.",
  },
};

const Credentials = Schema.Struct({
  origin: Schema.String,
  key: Schema.String,
  expired: Schema.optionalKey(Schema.Boolean),
});
const Receipt = Schema.Struct({
  origin: Schema.String,
  applicationId: Schema.String,
  previousIds: Schema.Array(Schema.String),
  deploymentId: Schema.optionalKey(Schema.String),
  submittedAt: Schema.Number,
  url: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  urlCheckedAt: Schema.optionalKey(Schema.Number),
  // Not confirmed by Dokploy (still uploading, or the confirmation was lost), so it may never arrive.
  uncertain: Schema.optionalKey(Schema.Boolean),
  // Dokploy keeps only recent records; this keeps a finished deploy's outcome after its record is gone.
  finalState: Schema.optionalKey(Schema.Literals(["ready", "error", "canceled"])),
});
type Receipt = typeof Receipt.Type;
const finalStates = { done: "ready", error: "error", cancelled: "canceled" } as const;
const AppMapping = Schema.Struct({ applicationId: Schema.String, initialized: Schema.Boolean });
const OwnedProject = Schema.Struct({ projectId: Schema.String });
const NewTarget = "p0code:create";
const QUEUE_TIMEOUT = 10 * 60 * 1000;
// How long an upload Dokploy confirmed may wait behind other builds before p0code stops waiting.
const QUEUE_LIMIT = 60 * 60 * 1000;
const decodeKeyIndex = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeKeyIndex = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const isUncertainUpload = Schema.is(UploadUncertainError);
const storageKey = (account: DeployAccountRef, key: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([account.accountId, key]))
    .digest("hex");
const unsupported = () =>
  Effect.fail(
    new PluginError({
      message: "Dokploy does not support this operation through p0code. Use the Dokploy dashboard.",
    }),
  );
const warnings = [
  {
    code: "drop-deployment",
    message:
      "Deploys upload the local working tree. Domains, environment variables and rollback are managed in Dokploy. Avoid concurrent deployments to the same application while a deployment is being queued.",
  },
];

const freshLogLines = (previous: ReadonlyArray<string>, lines: ReadonlyArray<string>) => {
  const sequence = [...lines, undefined, ...previous];
  const matches = new Array<number>(sequence.length).fill(0);
  for (let index = 1; index < sequence.length; index += 1) {
    let length = matches[index - 1] ?? 0;
    while (length > 0 && sequence[index] !== sequence[length]) length = matches[length - 1] ?? 0;
    if (sequence[index] === sequence[length]) length += 1;
    matches[index] = length;
  }
  return lines.slice(matches.at(-1) ?? 0);
};

export const createDokployDeployProvider = Effect.fn("Dokploy.createProvider")(function* (options: {
  readonly storage: DeployProviderStorage;
  readonly logsPollIntervalMs?: number;
  readonly logsMaxPolls?: number;
}) {
  const { storage } = options;
  const http = yield* HttpClient.HttpClient;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const storageLock = yield* Semaphore.make(1);

  const read = Effect.fn("Dokploy.read")(function* <A>(
    account: DeployAccountRef,
    key: string,
    schema: Schema.Codec<A, unknown>,
  ) {
    const value = yield* storage.get(storageKey(account, key));
    if (Option.isNone(value)) return undefined;
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(value.value).pipe(
      Effect.mapError(
        () =>
          new PluginError({ message: "Stored Dokploy data is invalid. Link the account again." }),
      ),
    );
  });
  const put = Effect.fn("Dokploy.put")(function* (
    account: DeployAccountRef,
    key: string,
    value: string,
  ) {
    if (
      key !== "credentials" &&
      Option.isNone(yield* storage.get(storageKey(account, "credentials")))
    )
      return yield* new PluginError({ message: "This Dokploy account was unlinked." });
    const name = storageKey(account, key);
    const indexKey = storageKey(account, "key-index");
    const stored = yield* storage.get(indexKey);
    const keys = Option.isSome(stored)
      ? yield* decodeKeyIndex(stored.value).pipe(
          Effect.mapError(
            () => new PluginError({ message: "Stored Dokploy key index is invalid." }),
          ),
        )
      : [];
    if (!keys.includes(name)) {
      const encoded = yield* encodeKeyIndex([...keys, name]).pipe(
        Effect.mapError(() => new PluginError({ message: "Could not encode Dokploy key index." })),
      );
      yield* storage.set(indexKey, encoded);
    }
    yield* storage.set(name, value);
  }, storageLock.withPermit);
  const write = (account: DeployAccountRef, key: string, value: unknown) =>
    put(account, key, JSON.stringify(value));
  const drop = Effect.fn("Dokploy.drop")(function* (account: DeployAccountRef, key: string) {
    const name = storageKey(account, key);
    const keys = (yield* read(account, "key-index", Schema.Array(Schema.String))) ?? [];
    yield* storage.remove(name);
    yield* storage.set(
      storageKey(account, "key-index"),
      yield* encodeKeyIndex(keys.filter((item) => item !== name)).pipe(
        Effect.mapError(() => new PluginError({ message: "Could not encode Dokploy key index." })),
      ),
    );
  }, storageLock.withPermit);
  const clientFor = Effect.fn("Dokploy.clientFor")(function* (account: DeployAccountRef) {
    const credentials = yield* read(account, "credentials", Credentials);
    if (!credentials)
      return yield* new PluginError({ message: "Link your Dokploy URL and API key first." });
    if (credentials.expired)
      return yield* new PluginError({
        message: "Dokploy API key expired or was revoked. Relink this account with a new key.",
      });
    const origin = yield* validateOrigin(credentials.origin);
    return makeClient(
      http,
      origin,
      credentials.key,
      Effect.gen(function* () {
        const current = yield* read(account, "credentials", Credentials);
        if (current?.key === credentials.key && current.origin === origin)
          yield* write(account, "credentials", { ...credentials, expired: true });
      }),
    );
  });
  const domains = Effect.fn("Dokploy.domains")(function* (
    account: DeployAccountRef,
    applicationId: string,
  ) {
    const client = yield* clientFor(account);
    const app = yield* client.application(applicationId);
    return app.domains.flatMap((domain) => {
      if (
        domain.enabled === false ||
        (domain.domainType && domain.domainType !== "application") ||
        domain.host.includes("*")
      )
        return [];
      try {
        const path = !domain.path
          ? "/"
          : domain.path.startsWith("/")
            ? domain.path
            : `/${domain.path}`;
        const url = new URL(`${domain.https ? "https" : "http"}://${domain.host}${path}`);
        if (url.username || url.password) return [];
        return [{ name: domain.host, url: url.href }];
      } catch {
        return [];
      }
    });
  });
  const Ids = Schema.Array(Schema.String);
  const abandoned = (receipt: Receipt, now: number) =>
    now - receipt.submittedAt >= (receipt.uncertain ? QUEUE_TIMEOUT : QUEUE_LIMIT);
  // Uploads still being sent by this process. A restart clears it, so an interrupted upload still times out.
  const uploading = new Set<string>();
  const appLocks = new Map<string, Semaphore.Semaphore>();
  /** Serializes record matching and receipt changes for one application. */
  const appLock = (account: DeployAccountRef, origin: string, applicationId: string) => {
    const key = JSON.stringify([account.accountId, origin, applicationId]);
    const existing = appLocks.get(key);
    if (existing) return existing;
    const created = Semaphore.makeUnsafe(1);
    appLocks.set(key, created);
    return created;
  };
  /**
   * Dokploy creates records in upload order and its upload API returns no ID, so waiting uploads take
   * the oldest unclaimed new record, in upload order, only here. An upload that waited too long with
   * no record is given up on and never claims one later. Call with appLock held.
   */
  const settle = Effect.fn("Dokploy.settle")(function* (
    account: DeployAccountRef,
    origin: string,
    applicationId: string,
  ) {
    const client = yield* clientFor(account);
    if (client.origin !== origin)
      return yield* new PluginError({
        message: "This account now points to a different Dokploy server. Link it again.",
      });
    const deployments = yield* client.deployments(applicationId);
    const present = new Set(deployments.map((item) => item.deploymentId));
    const claimedKey = `claimed:${origin}:${applicationId}`;
    const waitingKey = `waiting:${origin}:${applicationId}`;
    // Only records Dokploy still lists could be claimed twice, so the list stays short.
    const claimed = ((yield* read(account, claimedKey, Ids)) ?? []).filter((id) => present.has(id));
    // An upload sent by the build before waiting lists, still waiting for its record.
    const legacyKey = `pending:${origin}:${applicationId}`;
    const legacy = yield* storage.get(storageKey(account, legacyKey));
    const listed = (yield* read(account, waitingKey, Ids)) ?? [];
    const waiting =
      Option.isSome(legacy) && !listed.includes(legacy.value) ? [legacy.value, ...listed] : listed;
    const now = yield* Clock.currentTimeMillis;
    const stillWaiting: string[] = [];
    for (const id of waiting) {
      const receipt = yield* read(account, `deployment:${id}`, Receipt);
      if (!receipt) continue;
      // Already settled by a run that stopped before saving the list: keep its claim, don't re-match.
      if (receipt.deploymentId) {
        if (present.has(receipt.deploymentId) && !claimed.includes(receipt.deploymentId))
          claimed.push(receipt.deploymentId);
        continue;
      }
      if (receipt.finalState === "error") continue;
      const record = deployments
        .filter(
          (item) =>
            !receipt.previousIds.includes(item.deploymentId) &&
            !claimed.includes(item.deploymentId),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (record) {
        claimed.push(record.deploymentId);
        yield* write(account, `deployment:${id}`, {
          ...receipt,
          deploymentId: record.deploymentId,
          ...(record.status && record.status !== "running"
            ? { finalState: finalStates[record.status] }
            : {}),
        });
      } else if (!uploading.has(id) && abandoned(receipt, now))
        yield* write(account, `deployment:${id}`, { ...receipt, finalState: "error" });
      else stillWaiting.push(id);
    }
    if (stillWaiting.length !== waiting.length || Option.isSome(legacy)) {
      yield* write(account, claimedKey, claimed);
      yield* write(account, waitingKey, stillWaiting);
      if (Option.isSome(legacy)) yield* drop(account, legacyKey);
    }
    return { deployments, waiting: stillWaiting };
  });
  const storedReceipt = Effect.fn("Dokploy.storedReceipt")(function* (
    account: DeployAccountRef,
    id: string,
  ) {
    const receipt = yield* read(account, `deployment:${id}`, Receipt);
    if (!receipt)
      return yield* new PluginError({ message: "Unknown Dokploy deployment for this account." });
    return receipt;
  });
  const resolveDeployment = Effect.fn("Dokploy.resolveDeployment")(function* (
    account: DeployAccountRef,
    id: string,
  ) {
    const stored = yield* storedReceipt(account, id);
    const client = yield* clientFor(account);
    if (client.origin !== stored.origin)
      return yield* new PluginError({
        message:
          "This deployment belongs to a different Dokploy server. Link its account to read it.",
      });
    return yield* appLock(account, stored.origin, stored.applicationId).withPermit(
      Effect.gen(function* () {
        const { deployments, waiting } = yield* settle(
          account,
          stored.origin,
          stored.applicationId,
        );
        let receipt = yield* storedReceipt(account, id);
        const deployment = receipt.deploymentId
          ? deployments.find((item) => item.deploymentId === receipt.deploymentId)
          : undefined;
        // Dokploy keeps only recent records; keep a finished deploy's outcome for when it prunes it.
        const finalState =
          deployment?.status && deployment.status !== "running"
            ? finalStates[deployment.status]
            : undefined;
        if (finalState && finalState !== receipt.finalState) {
          receipt = { ...receipt, finalState };
          yield* write(account, `deployment:${id}`, receipt);
        }
        // Every upload still waiting for a record is on the list (including one being sent), so one
        // that isn't was given up on, also by the build before waiting lists.
        const expired =
          !receipt.deploymentId && (receipt.finalState === "error" || !waiting.includes(id));
        return {
          receipt,
          deployment,
          expired,
          stalled:
            !receipt.deploymentId &&
            !expired &&
            (yield* Clock.currentTimeMillis) - receipt.submittedAt >= QUEUE_TIMEOUT,
          missing: receipt.deploymentId !== undefined && !deployment,
        };
      }),
    );
  });
  /** Changes a stored receipt from its latest copy, so concurrent polls never undo each other. */
  const updateReceipt = Effect.fn("Dokploy.updateReceipt")(function* (
    account: DeployAccountRef,
    id: string,
    change: (receipt: Receipt) => Receipt,
  ) {
    // A receipt removed meanwhile (the account was unlinked) has nothing left to change.
    const stored = yield* read(account, `deployment:${id}`, Receipt);
    if (!stored) return;
    yield* appLock(account, stored.origin, stored.applicationId).withPermit(
      Effect.gen(function* () {
        const latest = yield* read(account, `deployment:${id}`, Receipt);
        if (latest) yield* write(account, `deployment:${id}`, change(latest));
      }),
    );
  });

  const provider: DeployProvider = {
    link: Effect.fn("Dokploy.link")(function* (input) {
      const origin = yield* validateOrigin(input.account.teamId);
      const key = input.token?.trim();
      if (!key)
        return yield* new PluginError({
          message: "Enter a Dokploy API key from Settings → API / Profile.",
        });
      yield* makeClient(http, origin, key).projects();
      yield* write(input.account, "credentials", { origin, key });
      return { _tag: "linked", accountLabel: origin, teamId: origin, warnings };
    }),
    unlink: Effect.fn("Dokploy.unlink")(
      function* (account) {
        const keys = (yield* read(account, "key-index", Schema.Array(Schema.String))) ?? [];
        for (const key of keys) yield* storage.remove(key);
        yield* storage.remove(storageKey(account, "credentials"));
        yield* storage.remove(storageKey(account, "key-index"));
      },
      storageLock.withPermit,
      lock.withPermit,
    ),
    // No identity on purpose: the origin names a server, not a user, so re-linking the same
    // server with a different API key must not merge into (and overwrite) the existing account.
    status: Effect.fn("Dokploy.status")(function* (account) {
      const credentials = yield* read(account, "credentials", Credentials);
      return credentials
        ? {
            state: credentials.expired ? "expired" : "linked",
            accountLabel: credentials.origin,
            message: credentials.expired
              ? "Dokploy API key expired or was revoked. Relink this account with a new key."
              : null,
            warnings,
          }
        : { state: "unlinked", accountLabel: null, message: null };
    }),
    listProjects: Effect.fn("Dokploy.listProjects")(function* (account) {
      const client = yield* clientFor(account);
      const projects = yield* client.projects();
      return [
        {
          id: NewTarget,
          name: "Create an application for this project",
          kind: "docker-app" as const,
          createsNew: true,
        },
        ...projects.flatMap((project) =>
          project.environments.flatMap((env) =>
            env.applications.map((app) => ({
              id: app.applicationId,
              name: `${project.name} / ${env.name} / ${app.name}`,
              appName: app.name,
              kind: "docker-app" as const,
            })),
          ),
        ),
      ];
    }),
    deploy: Effect.fn("Dokploy.deploy")(function* (input) {
      if (input.target.kind !== "docker-app")
        return yield* new PluginError({ message: "Dokploy requires a docker-app target." });
      if (input.source.kind !== "local-build")
        return yield* new PluginError({
          message: "Dokploy deploys upload the local project. Select local-build as the source.",
        });
      if (Object.keys({ ...input.source.env, ...input.envVars }).length > 0)
        return yield* new PluginError({
          message:
            "Set environment variables in Dokploy before deploying. p0code does not upload .env files or set Dokploy variables.",
        });
      const root = input.source.projectRoot;
      const directory = input.source.directory ?? root;
      if (!root || !directory)
        return yield* new PluginError({
          message: "Dokploy needs the local project root and upload folder.",
        });
      const bundle = yield* packProject(directory, root).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const client = yield* clientFor(input.account);
      let applicationId = input.target.id;
      let mappingKey: string | undefined;
      let initialize = false;
      if (applicationId === NewTarget) {
        const name = input.source.projectName ?? path.basename(root);
        const appName = input.environment === "preview" ? `${name}-preview` : name;
        const projectKey = `project:${client.origin}:${input.source.projectId ?? root}`;
        mappingKey = `application:${client.origin}:${input.source.projectId ?? root}:${input.environment}`;
        const saved = yield* read(input.account, mappingKey, AppMapping);
        const owned = yield* read(input.account, projectKey, OwnedProject);
        const projects = yield* client.projects();
        const project = projects.find((item) => item.projectId === owned?.projectId);
        if (
          saved &&
          project?.environments.some((env) =>
            env.applications.some((app) => app.applicationId === saved.applicationId),
          )
        ) {
          applicationId = saved.applicationId;
          initialize = !saved.initialized;
        } else {
          // Never make a second app with a name Dokploy already has; link the existing one.
          const duplicate = projects
            .filter((item) => item.projectId === owned?.projectId || item.name === name)
            .flatMap((item) =>
              item.environments.flatMap((env) =>
                env.applications
                  .filter((app) => app.name === appName)
                  .map(() => `${item.name} / ${env.name} / ${appName}`),
              ),
            )[0];
          if (duplicate !== undefined)
            return yield* new PluginError({
              message: `Dokploy already has an application named ${duplicate}. Link it as this project's target instead of creating another.`,
            });
          let environmentId = (
            project?.environments.find((env) => env.isDefault) ?? project?.environments[0]
          )?.environmentId;
          if (!environmentId) {
            if (projects.some((item) => item.name === name))
              return yield* new PluginError({
                message:
                  "A Dokploy project with this name already exists. Link one of its applications as this project's target instead of creating another; or rename the local project.",
              });
            const created = yield* client.createProject(name);
            environmentId = created.environment.environmentId;
            yield* write(input.account, projectKey, { projectId: created.project.projectId });
          }
          applicationId = (yield* client.createApplication(appName, environmentId)).applicationId;
          initialize = true;
          yield* write(input.account, mappingKey, { applicationId, initialized: false });
        }
      }
      const waitingKey = `waiting:${client.origin}:${applicationId}`;
      const locked = appLock(input.account, client.origin, applicationId);
      const { deployments: previous, waiting } = yield* locked.withPermit(
        settle(input.account, client.origin, applicationId),
      );
      const now = yield* Clock.currentTimeMillis;
      for (const waitingId of waiting) {
        const queued = yield* read(input.account, `deployment:${waitingId}`, Receipt);
        if (queued && now - queued.submittedAt < QUEUE_TIMEOUT)
          return yield* new PluginError({
            message:
              "Dokploy is still queuing the previous upload. Wait until its deployment record appears before deploying again.",
          });
      }
      const deploymentId = yield* random.uuidV4();
      if (initialize) {
        yield* client.buildType(applicationId, bundle.dockerfile);
        if (mappingKey)
          yield* write(input.account, mappingKey, { applicationId, initialized: true });
      }
      const upload = yield* Effect.gen(function* () {
        uploading.add(deploymentId);
        // Until Dokploy confirms the upload, treat it as possibly lost (also if p0code stops mid-upload).
        yield* locked.withPermit(
          Effect.gen(function* () {
            yield* write(input.account, `deployment:${deploymentId}`, {
              origin: client.origin,
              applicationId,
              previousIds: previous.map((item) => item.deploymentId),
              submittedAt: yield* Clock.currentTimeMillis,
              uncertain: true,
            });
            const queue = (yield* read(input.account, waitingKey, Ids)) ?? [];
            yield* write(input.account, waitingKey, [...queue, deploymentId]);
          }),
        );
        const result = yield* client.upload(applicationId, bundle.bytes).pipe(Effect.result);
        if (result._tag === "Failure" && !isUncertainUpload(result.failure.cause)) return result;
        // The wait for a record starts when the upload attempt ends.
        const queuedAt = yield* Clock.currentTimeMillis;
        yield* updateReceipt(
          input.account,
          deploymentId,
          ({ uncertain: _uncertain, ...receipt }) => ({
            ...receipt,
            submittedAt: queuedAt,
            ...(result._tag === "Failure"
              ? {
                  uncertain: true,
                  message:
                    "Upload confirmation was lost. Checking Dokploy for ten minutes after the upload attempt; avoid retrying until then.",
                }
              : {}),
          }),
        );
        return result;
      }).pipe(Effect.ensuring(Effect.sync(() => uploading.delete(deploymentId))));
      if (upload._tag === "Failure" && !isUncertainUpload(upload.failure.cause)) {
        yield* locked.withPermit(
          Effect.gen(function* () {
            const queue = (yield* read(input.account, waitingKey, Ids)) ?? [];
            yield* write(
              input.account,
              waitingKey,
              queue.filter((id) => id !== deploymentId),
            );
            yield* drop(input.account, `deployment:${deploymentId}`);
          }),
        );
        return yield* upload.failure;
      }
      const url = (yield* domains(input.account, applicationId).pipe(
        Effect.orElseSucceed(() => []),
      ))[0]?.url;
      const checkedAt = yield* Clock.currentTimeMillis;
      yield* updateReceipt(input.account, deploymentId, ({ url: _url, ...receipt }) => ({
        ...receipt,
        urlCheckedAt: checkedAt,
        ...(url ? { url } : {}),
      }));
      return { deploymentId, ...(url ? { url } : {}) };
    }, lock.withPermit),
    deploymentStatus: Effect.fn("Dokploy.deploymentStatus")(function* (input) {
      const { receipt, deployment, expired, stalled, missing } = yield* resolveDeployment(
        input.account,
        input.deploymentId,
      );
      let url = receipt.url;
      const now = yield* Clock.currentTimeMillis;
      if (!receipt.urlCheckedAt || now - receipt.urlCheckedAt >= 30_000) {
        const fresh = yield* domains(input.account, receipt.applicationId).pipe(Effect.result);
        if (fresh._tag === "Success") url = fresh.success[0]?.url;
        const checked = url;
        yield* updateReceipt(
          input.account,
          input.deploymentId,
          ({ url: previousUrl, ...rest }) => ({
            ...rest,
            ...(fresh._tag === "Success"
              ? checked
                ? { url: checked }
                : {}
              : previousUrl
                ? { url: previousUrl }
                : {}),
            urlCheckedAt: now,
          }),
        );
      }
      const states = {
        running: "building",
        done: "ready",
        error: "error",
        cancelled: "canceled",
      } as const;
      return {
        deploymentId: input.deploymentId,
        state: missing
          ? (receipt.finalState ?? "error")
          : expired
            ? "error"
            : deployment?.status
              ? states[deployment.status]
              : "queued",
        ...(expired
          ? {
              // Only a confirmed upload this build gave up on waited an hour; older ones waited ten minutes.
              message:
                receipt.uncertain || receipt.finalState !== "error"
                  ? "Dokploy did not create a deployment record within ten minutes after upload. Check Dokploy; you can deploy again."
                  : "Dokploy hasn't started this deployment after an hour, so p0code stopped waiting for it. Check Dokploy; you can deploy again.",
            }
          : missing && !receipt.finalState
            ? { message: "This deployment record was removed from Dokploy." }
            : stalled
              ? {
                  message:
                    "Dokploy hasn't started this deployment after ten minutes. It may be waiting behind other builds; check Dokploy.",
                }
              : receipt.message && !receipt.deploymentId
                ? { message: receipt.message }
                : {}),
        ...(url ? { url } : {}),
      };
    }),
    logs: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const client = yield* clientFor(input.account);
          let previous: string[] = [];
          return Stream.paginate(0, (poll) =>
            Effect.gen(function* () {
              if (poll > 0) yield* Effect.sleep(options.logsPollIntervalMs ?? 1500);
              const { deployment, expired, missing } = yield* resolveDeployment(
                input.account,
                input.deploymentId,
              );
              const text = deployment ? yield* client.logs(deployment.deploymentId) : "";
              const credentials = yield* read(input.account, "credentials", Credentials);
              const safe = credentials ? text.replaceAll(credentials.key, "[redacted]") : text;
              const lines = safe.split(/\r?\n/).filter((line) => line.length > 0);
              const fresh = freshLogLines(previous, lines);
              previous = lines;
              const final =
                expired ||
                missing ||
                deployment?.status === "done" ||
                deployment?.status === "error" ||
                deployment?.status === "cancelled";
              return [
                fresh,
                !input.follow || final || poll + 1 >= (options.logsMaxPolls ?? 240)
                  ? Option.none<number>()
                  : Option.some(poll + 1),
              ] as const;
            }),
          );
        }),
      ),
    listDomains: Effect.fn("Dokploy.listDomains")(function* ({
      account,
      target,
      projectId,
      environment,
    }) {
      if (target.id !== NewTarget) return yield* domains(account, target.id);
      if (!projectId) return [];
      const client = yield* clientFor(account);
      const mapping =
        (yield* read(
          account,
          `application:${client.origin}:${projectId}:${environment ?? "production"}`,
          AppMapping,
        )) ??
        (yield* read(
          account,
          `application:${client.origin}:${projectId}:${environment === "preview" ? "production" : "preview"}`,
          AppMapping,
        ));
      return mapping ? yield* domains(account, mapping.applicationId) : [];
    }),
    rollback: unsupported,
    setEnv: unsupported,
  };
  return checkDeployProvider(descriptor, provider);
});

export const dokployPlugin = defineDeployProvider({
  manifest: {
    id: "dokploy",
    name: "Dokploy",
    version: "0.1.0",
    unofficial: true,
    description:
      "Upload local projects to your Dokploy server, follow deployments and build logs, and open configured domains.",
    externalServices: ["Your Dokploy server"],
    capabilities: ["deploy:provider", "network:outbound"],
    httpRoutes: [],
  },
  provider: descriptor,
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    return { deploy: yield* createDokployDeployProvider({ storage: context.storage }) };
  }),
});
