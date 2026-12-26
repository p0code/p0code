import * as Path from "effect/Path";
import {
  CommandId,
  isRuntimeModeAbove,
  type OrchestrationV2DomainEvent,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { permissionReviewerConfig } from "../permissionReviewerConfig.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { reviewWithModel } from "./ModelPermissionReviewer.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Never run a command supplied by a repository, provider or connected client.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const reviewer = yield* permissionReviewerConfig;
    if (!reviewer) return;
    const settings = yield* ServerSettingsService;
    const path = yield* Path.Path;
    const engine = yield* OrchestratorV2;
    const store = yield* ProjectionStoreV2;
    const runner = yield* ProcessRunner.ProcessRunner;
    const scope = yield* Effect.scope;
    const active = new Set<string>();

    const read = Effect.fn("PermissionReviewer.read")(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      if (!(yield* settings.getSettings).permissionReviewerEnabled) return null;
      const { request, item, node, session } = yield* store.getRuntimeResponseContext(
        threadId,
        requestId,
      );
      if (
        request?.status !== "pending" ||
        request.responseCapability.type !== "live" ||
        item?.type !== "approval_request" ||
        item.status !== "waiting" ||
        request.kind !== item.requestKind ||
        !node?.runId ||
        item.runId !== node.runId ||
        item.manualReviewOnly ||
        item.fullAccessOverride ||
        item.pushHooks ||
        item.appName ||
        !["command", "file-change", "file-read"].includes(item.requestKind) ||
        !item.prompt?.trim() ||
        (item.options && !item.options.some((o) => o.decision === "accept" && !o.warning))
      )
        return null;
      if (
        reviewer.type === "model" &&
        (!item.exactAutoShellCommand ||
          item.requestKind !== "command" ||
          item.reason !== undefined ||
          !session ||
          session.id !== request.responseCapability.providerSessionId ||
          isRuntimeModeAbove("auto", settings.managedPolicy?.limits?.maxRuntimeMode))
      )
        return null;
      const thread = yield* engine.getThreadShell(threadId);
      if (
        thread?.runtimeMode !== "auto" ||
        thread.interactionMode !== "default" ||
        thread.archivedAt ||
        thread.deletedAt
      )
        return null;
      const { runs, attempts, providerTurns } = yield* store.getThreadRecords(
        threadId,
        ["runs", "attempts", "providerTurns"],
        {
          runIds: [node.runId],
          providerTurnIds: request.providerTurnId ? [request.providerTurnId] : [],
        },
      );
      const run = runs.find((r) => r.id === node.runId);
      const attempt = attempts.find((a) => a.id === run?.activeAttemptId);
      if (
        attempt?.startedModes?.runtimeMode !== "auto" ||
        attempt.startedModes.interactionMode !== "default"
      )
        return null;
      if (
        reviewer.type === "model" &&
        (attempt.status !== "running" ||
          attempt.providerInstanceId !== session?.providerInstanceId ||
          !providerTurns.some(
            (turn) =>
              turn.id === request.providerTurnId &&
              turn.runAttemptId === attempt.id &&
              turn.status === "running",
          ))
      )
        return null;
      const input = yield* encode({
        threadId,
        projectId: thread.projectId,
        requestId,
        attemptId: attempt.id,
        providerInstanceId: attempt.providerInstanceId,
        sessionId: request.responseCapability.providerSessionId,
        kind: item.requestKind,
        prompt: item.prompt,
        reason: item.reason,
        options: item.options,
      });
      return { input, command: item.prompt };
    });
    const review = Effect.fn("PermissionReviewer.review")(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      const pending = yield* read(threadId, requestId);
      if (!pending || pending.input.length > 65536) return;
      if (reviewer.type === "model") {
        if (!(yield* reviewWithModel(reviewer, pending.command).pipe(Effect.timeout("15 seconds"))))
          return;
      } else {
        const result = yield* runner.run({
          command: reviewer.path,
          args: [],
          cwd: path.dirname(reviewer.path),
          stdin: pending.input + "\n",
          timeout: "15 seconds",
          maxOutputBytes: 4096,
        });
        if (
          result.code !== 0 ||
          result.timedOut ||
          result.stdoutTruncated ||
          result.stdoutInvalidUtf8 ||
          result.stdout.trim() !== "allow-once"
        )
          return;
      }
      // The user may already have answered or switched modes while the reviewer ran.
      if ((yield* read(threadId, requestId))?.input !== pending.input) return;
      yield* engine.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`server:permission-review:${threadId}:${requestId}`),
        threadId,
        requestId,
        decision: "accept",
      });
      yield* Effect.logInfo("Custom permission reviewer approved once", { threadId, requestId });
    });
    // Providers publish the request and its display item in either order.
    const handle = Effect.fn("PermissionReviewer.handle")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      const requestId =
        event.type === "runtime-request.updated" && event.payload.status === "pending"
          ? event.payload.id
          : event.type === "turn-item.updated" &&
              event.payload.type === "approval_request" &&
              event.payload.status === "waiting"
            ? event.payload.requestId
            : null;
      if (!requestId || active.size >= 4) return;
      const key = `${event.threadId.length}:${event.threadId}${requestId}`;
      if (active.has(key)) return;
      active.add(key);
      yield* Effect.sleep("50 millis").pipe(
        Effect.andThen(review(event.threadId, requestId)),
        Effect.catchCause(() =>
          Effect.logWarning(
            "Permission review failed or expired. Leaving unresolved requests for manual review.",
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            active.delete(key);
          }),
        ),
        Effect.forkIn(scope),
      );
    });
    yield* forkParked(Stream.runForEach(engine.streamDomainEvents, handle));
  }),
);
