/**
 * Deploys through an agent on the same provider that hosts the page: a Claude thread for Claude
 * Artifacts, a Codex thread for ChatGPT sites. The thread builds the static output, publishes it
 * and returns `{ url }` as its run output, which the deployment status reads until it settles.
 */
import {
  type DeployProviderDeployInput,
  type DeployProviderProject,
  CommandId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { checkDeployProvider, type DeployProvider, PluginError } from "@t3tools/plugin-api";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { BuiltinDeployProviderInfo } from "../BuiltinDeployProviders.ts";
import {
  type AgentPublishSpec,
  pickPublishAgent,
  publishAvailability,
  publishInstanceName,
} from "./availability.ts";

const PROJECT_ID = "default";
const THREAD_PREFIX = "thread|";

/** Publish threads must not be able to start another deploy from inside their own run. */
const agentPublishThreads = new Set<string>();
export const isAgentPublishThread = (threadId: string, title: string): boolean =>
  agentPublishThreads.has(threadId) ||
  (title.startsWith("Publish ") && title.includes(" to ") && /Artifacts|sites/.test(title));

const PublishedUrl = Schema.Struct({ url: Schema.String });
const decodePublishedUrl = Schema.decodeUnknownOption(PublishedUrl);

const isPluginError = Schema.is(PluginError);

const THREAD_SETTLED = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

/** `thread|<threadId>` (older) or `thread|<threadId>|<runId>`, which pins the run that published. */
const parsePublishDeployment = (
  deploymentId: string,
): { readonly threadId: ThreadId; readonly runId: string | null } | null => {
  if (!deploymentId.startsWith(THREAD_PREFIX)) return null;
  const [thread, run] = deploymentId.slice(THREAD_PREFIX.length).split("|");
  return thread === undefined || thread.length === 0
    ? null
    : { threadId: thread as ThreadId, runId: run === undefined || run.length === 0 ? null : run };
};

const pluginError = (cause: unknown): PluginError =>
  isPluginError(cause)
    ? cause
    : new PluginError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

export const agentPublishInfo = (spec: AgentPublishSpec): BuiltinDeployProviderInfo => ({
  id: spec.id,
  label: spec.label,
  icon: spec.icon,
  version: "1.0.0",
  description: spec.description,
  supportedOperations: [
    "link",
    "unlink",
    "status",
    "list-projects",
    "deploy",
    "deployment-status",
    "logs",
  ],
  supportedTargetKinds: [],
  supportedSourceKinds: ["local-build"],
});

export const makeAgentPublishProvider = Effect.fn("makeAgentPublishProvider")(function* (
  spec: AgentPublishSpec,
) {
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const requireAgent = Effect.fn("AgentPublishProvider.requireAgent")(function* (
    instanceId?: string,
  ) {
    const providers = yield* registry.getProviders;
    const now = yield* DateTime.now;
    const choice = pickPublishAgent({
      spec,
      providers,
      now: DateTime.toEpochMillis(now),
      instanceId,
    });
    if (!choice.ok) return yield* new PluginError({ message: choice.reason });
    return {
      ...choice.agent,
      name: publishInstanceName(spec, choice.agent.provider, providers),
    };
  });

  const threadOf = Effect.fn("AgentPublishProvider.threadOf")(function* (deploymentId: string) {
    const parsed = parsePublishDeployment(deploymentId);
    if (parsed === null) {
      return yield* new PluginError({ message: "Unknown publish deployment." });
    }
    const shell = yield* threads.getThreadShell(parsed.threadId).pipe(Effect.mapError(pluginError));
    if (shell === null) {
      return yield* new PluginError({
        message: "The thread that published this site was deleted.",
      });
    }
    return { threadId: parsed.threadId, runId: parsed.runId, projectId: shell.projectId };
  });

  const runOf = Effect.fn("AgentPublishProvider.runOf")(function* (
    threadId: ThreadId,
    runId: string | null,
  ) {
    const { runs } = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(pluginError));
    return runId === null
      ? (runs[runs.length - 1] ?? null)
      : (runs.find((run) => run.id === runId) ?? null);
  });

  const provider: DeployProvider = {
    link: ({ account }) =>
      requireAgent(account.teamId).pipe(
        Effect.map((agent) => ({
          _tag: "linked" as const,
          accountLabel: agent.name,
          teamId: agent.provider.instanceId,
        })),
      ),
    unlink: () => Effect.void,
    status: (account) =>
      requireAgent(account.teamId).pipe(
        Effect.map((agent) => ({
          state: "linked" as const,
          accountLabel: agent.name,
          identity: agent.provider.instanceId,
          message: null,
        })),
        Effect.catch((error) =>
          Effect.succeed({
            state: "error" as const,
            accountLabel: null,
            ...(account.teamId === undefined ? {} : { identity: account.teamId }),
            message: error.message,
          }),
        ),
      ),
    listProjects: (): Effect.Effect<ReadonlyArray<DeployProviderProject>, PluginError> =>
      Effect.succeed([{ id: PROJECT_ID, name: "Published site", kind: "pages" }]),
    deploy: Effect.fn("AgentPublishProvider.deploy")(function* (input: DeployProviderDeployInput) {
      if (input.source.kind !== "local-build") {
        return yield* new PluginError({
          message: `${spec.label} publishes a static build from this machine; choose Local build.`,
        });
      }
      if (input.envVars !== undefined && Object.keys(input.envVars).length > 0) {
        return yield* new PluginError({
          message: "Static sites published through an agent take no runtime variables.",
        });
      }
      const projectId = input.source.projectId;
      const directory = input.source.directory ?? input.source.projectRoot;
      if (projectId === undefined || directory === undefined) {
        return yield* new PluginError({
          message: "This deploy did not name a project folder to build.",
        });
      }
      const agent = yield* requireAgent(input.account.teamId);
      const name = path.basename(directory);
      const launched = yield* launches
        .launch({
          commandId: CommandId.make(yield* random.uuidV4()),
          projectId: ProjectId.make(projectId),
          title: `Publish ${name} to ${spec.label}`,
          modelSelection: { instanceId: agent.provider.instanceId, model: agent.model },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            text: [
              `Publish the static site in ${directory} to ${spec.label}.`,
              `Build it if it is not built yet, then ${spec.publish}.`,
              "Only static files are supported: no server, database or runtime process.",
              "Do not deploy anywhere else. When the site is live, reply with its public URL in the structured result.",
            ].join("\n"),
            attachments: [],
            outputSchema: {
              type: "object",
              properties: { url: { type: "string" } },
              required: ["url"],
              additionalProperties: false,
            },
          },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.mapError(pluginError));
      const launchedRuns =
        launched.projection.runs.length > 0
          ? launched.projection.runs
          : (yield* threads
              .getThreadRecords(launched.threadId, ["runs"])
              .pipe(Effect.mapError(pluginError))).runs;
      agentPublishThreads.add(launched.threadId);
      const runId = launchedRuns.at(-1)?.id;
      return {
        deploymentId: `${THREAD_PREFIX}${launched.threadId}${runId === undefined ? "" : `|${runId}`}`,
      };
    }),
    deploymentStatus: Effect.fn("AgentPublishProvider.deploymentStatus")(function* (input) {
      const { threadId, runId } = yield* threadOf(input.deploymentId);
      const run = yield* runOf(threadId, runId);
      if (run === null) {
        return runId === null
          ? { deploymentId: input.deploymentId, state: "queued" as const }
          : {
              deploymentId: input.deploymentId,
              state: "error" as const,
              message: "The publish run is no longer in this thread.",
            };
      }
      const url = decodePublishedUrl(run.output?.value).pipe(Option.getOrNull);
      if (run.status === "completed") {
        return url === null
          ? {
              deploymentId: input.deploymentId,
              state: "error" as const,
              message: `The ${spec.providerName} agent finished without a URL. Open its thread to see what it published.`,
            }
          : { deploymentId: input.deploymentId, state: "ready" as const, url: url.url };
      }
      if (THREAD_SETTLED.has(run.status)) {
        return {
          deploymentId: input.deploymentId,
          state: "error" as const,
          message: `The ${spec.providerName} publish run ${run.status}. Open its thread for the log.`,
        };
      }
      return { deploymentId: input.deploymentId, state: "building" as const };
    }),
    logs: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { threadId, runId, projectId } = yield* threadOf(input.deploymentId);
          const run = yield* runOf(threadId, runId);
          if (run === null) return Stream.empty;
          const { turnItems } = yield* threads.getProjectThreadRecords(
            { projectId, threadId },
            ["turnItems"],
            { turnItemRunIds: [run.id], turnItemTypes: ["assistant_message", "user_message"] },
          );
          const lines = turnItems
            .flatMap((item) =>
              item.type === "assistant_message" || item.type === "user_message"
                ? item.text.split("\n")
                : [],
            )
            .filter((line) => line.trim().length > 0)
            .slice(-200);
          return Stream.fromIterable(lines);
        }).pipe(Effect.mapError(pluginError)),
      ),
    rollback: () =>
      Effect.fail(
        new PluginError({
          message: `${spec.label} has no older build to restore. Publish again to replace the site.`,
        }),
      ),
    listDomains: () => Effect.succeed([]),
    setEnv: () =>
      Effect.fail(
        new PluginError({ message: "Static sites published this way take no runtime variables." }),
      ),
  };

  return checkDeployProvider({ id: spec.id, label: spec.label, icon: spec.icon }, provider);
});

export const agentPublishAvailability = Effect.fn("agentPublishAvailability")(function* (
  spec: AgentPublishSpec,
) {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const providers = yield* registry.getProviders;
  return yield* publishAvailability({ spec, providers });
});
