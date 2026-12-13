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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { makeClient, validateOrigin } from "./client.ts";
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
  supportedTargetKinds: ["docker-app"],
  supportedSourceKinds: ["local-build"],
  link: {
    accountIdLabel: "Dokploy URL",
    accountIdPlaceholder: "https://dokploy.example.com",
    tokenLabel: "API key",
    hint: "Enter your Dokploy URL and an API key from Settings → API / Profile. Uploads use Dokploy's drop deployment API; update older Dokploy servers first.",
  },
};

const Credentials = Schema.Struct({ origin: Schema.String, key: Schema.String });
const Receipt = Schema.Struct({
  origin: Schema.String,
  applicationId: Schema.String,
  previousIds: Schema.Array(Schema.String),
  deploymentId: Schema.optionalKey(Schema.String),
});
const NewTarget = "p0code:create";
const storageKey = (account: DeployAccountRef, key: string) => `${account.accountId}:${key}`;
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
  const write = (account: DeployAccountRef, key: string, value: unknown) =>
    storage.set(storageKey(account, key), JSON.stringify(value));
  const clientFor = Effect.fn("Dokploy.clientFor")(function* (account: DeployAccountRef) {
    const credentials = yield* read(account, "credentials", Credentials);
    if (!credentials)
      return yield* new PluginError({ message: "Link your Dokploy URL and API key first." });
    const origin = yield* validateOrigin(credentials.origin);
    return makeClient(http, origin, credentials.key);
  });
  const domains = Effect.fn("Dokploy.domains")(function* (
    account: DeployAccountRef,
    applicationId: string,
  ) {
    const client = yield* clientFor(account);
    const app = yield* client.application(applicationId);
    return app.domains.flatMap((domain) => {
      try {
        const url = new URL(
          `${domain.https ? "https" : "http"}://${domain.host}${domain.path || "/"}`,
        );
        if (url.username || url.password) return [];
        return [{ name: domain.host, url: url.href }];
      } catch {
        return [];
      }
    });
  });
  const resolveDeployment = Effect.fn("Dokploy.resolveDeployment")(function* (
    account: DeployAccountRef,
    id: string,
  ) {
    const receipt = yield* read(account, `deployment:${id}`, Receipt);
    if (!receipt)
      return yield* new PluginError({ message: "Unknown Dokploy deployment for this account." });
    const client = yield* clientFor(account);
    if (client.origin !== receipt.origin)
      return yield* new PluginError({
        message:
          "This deployment belongs to a different Dokploy server. Link its account to read it.",
      });
    const deployments = yield* client.deployments(receipt.applicationId);
    const deployment = receipt.deploymentId
      ? deployments.find((item) => item.deploymentId === receipt.deploymentId)
      : deployments
          .filter((item) => !receipt.previousIds.includes(item.deploymentId))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (receipt.deploymentId && !deployment)
      return yield* new PluginError({
        message: "This deployment record was removed from Dokploy.",
      });
    if (deployment && !receipt.deploymentId)
      yield* write(account, `deployment:${id}`, {
        ...receipt,
        deploymentId: deployment.deploymentId,
      });
    if (deployment) {
      const pendingKey = storageKey(account, `pending:${client.origin}:${receipt.applicationId}`);
      const pending = yield* storage.get(pendingKey);
      if (Option.isSome(pending) && pending.value === id) yield* storage.remove(pendingKey);
    }
    return { receipt, deployment };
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
    unlink: (account) => storage.remove(storageKey(account, "credentials")),
    status: Effect.fn("Dokploy.status")(function* (account) {
      const credentials = yield* read(account, "credentials", Credentials);
      return credentials
        ? { state: "linked", accountLabel: credentials.origin, message: null, warnings }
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
        },
        ...projects.flatMap((project) =>
          project.environments.flatMap((env) =>
            env.applications.map((app) => ({
              id: app.applicationId,
              name: `${project.name} / ${env.name} / ${app.name}`,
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
      if (applicationId === NewTarget) {
        const name = path.basename(root);
        const appName = input.environment === "preview" ? `${name}-preview` : name;
        const mappingKey = `application:${client.origin}:${input.source.projectId ?? root}:${input.environment}`;
        const saved = yield* storage.get(storageKey(input.account, mappingKey));
        if (Option.isSome(saved)) applicationId = saved.value;
        else {
          const projects = yield* client.projects();
          let environmentId = projects.find((project) => project.name === name)?.environments[0]
            ?.environmentId;
          if (!environmentId)
            environmentId = (yield* client.createProject(name)).environment.environmentId;
          const existing = projects
            .flatMap((project) => project.environments)
            .find((env) => env.environmentId === environmentId)
            ?.applications.find((app) => app.name === appName);
          applicationId =
            existing?.applicationId ??
            (yield* client.createApplication(appName, environmentId)).applicationId;
          yield* storage.set(storageKey(input.account, mappingKey), applicationId);
        }
      }
      const pendingKey = storageKey(input.account, `pending:${client.origin}:${applicationId}`);
      const pending = yield* storage.get(pendingKey);
      if (Option.isSome(pending)) {
        const { deployment } = yield* resolveDeployment(input.account, pending.value);
        if (!deployment)
          return yield* new PluginError({
            message:
              "Dokploy is still queuing the previous upload. Wait until its deployment record appears before deploying again.",
          });
      }
      const previous = yield* client.deployments(applicationId);
      const deploymentId = yield* random.uuidV4();
      yield* client.buildType(applicationId, bundle.dockerfile);
      yield* write(input.account, `deployment:${deploymentId}`, {
        origin: client.origin,
        applicationId,
        previousIds: previous.map((item) => item.deploymentId),
      });
      yield* client.upload(applicationId, bundle.bytes);
      yield* storage.set(pendingKey, deploymentId);
      const url = (yield* domains(input.account, applicationId))[0]?.url;
      return { deploymentId, ...(url ? { url } : {}) };
    }, lock.withPermit),
    deploymentStatus: Effect.fn("Dokploy.deploymentStatus")(function* (input) {
      const { receipt, deployment } = yield* resolveDeployment(input.account, input.deploymentId);
      const url = (yield* domains(input.account, receipt.applicationId))[0]?.url;
      const states = {
        running: "building",
        done: "ready",
        error: "error",
        cancelled: "canceled",
      } as const;
      return {
        deploymentId: input.deploymentId,
        state: deployment?.status ? states[deployment.status] : "queued",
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
              const { deployment } = yield* resolveDeployment(input.account, input.deploymentId);
              const text = deployment ? yield* client.logs(deployment.deploymentId) : "";
              const credentials = yield* read(input.account, "credentials", Credentials);
              const safe = credentials ? text.replaceAll(credentials.key, "[redacted]") : text;
              const lines = safe.split(/\r?\n/).filter((line) => line.length > 0);
              const fresh = freshLogLines(previous, lines);
              previous = lines;
              const final =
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
    listDomains: ({ account, target }) =>
      target.id === NewTarget ? Effect.succeed([]) : domains(account, target.id),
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
