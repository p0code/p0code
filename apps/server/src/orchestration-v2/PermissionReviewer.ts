import * as Path from "effect/Path";
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Never run a command supplied by a repository, provider or connected client.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const executable = yield* Config.String("P0CODE_PERMISSION_REVIEWER").pipe(
      Config.withDefault(""),
    );
    if (!executable) return;
    const path = yield* Path.Path;
    if (!path.isAbsolute(executable)) {
      yield* Effect.logWarning(
        "P0CODE_PERMISSION_REVIEWER must be an absolute path. Keeping manual approvals.",
      );
      return;
    }
    const engine = yield* OrchestratorV2;
    const store = yield* ProjectionStoreV2;
    const runner = yield* ProcessRunner.ProcessRunner;
    const scope = yield* Effect.scope;
    const active = new Set<string>();

    const read = Effect.fn("PermissionReviewer.read")(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      const { request, item, node } = yield* store.getRuntimeResponseContext(threadId, requestId);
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
      const thread = yield* engine.getThreadShell(threadId);
      if (
        thread?.runtimeMode !== "auto" ||
        thread.interactionMode !== "default" ||
        thread.archivedAt ||
        thread.deletedAt
      )
        return null;
      const { runs, attempts } = yield* store.getThreadRecords(threadId, ["runs", "attempts"], {
        runIds: [node.runId],
      });
      const run = runs.find((r) => r.id === node.runId);
      const attempt = attempts.find((a) => a.id === run?.activeAttemptId);
      if (
        attempt?.startedModes?.runtimeMode !== "auto" ||
        attempt.startedModes.interactionMode !== "default"
      )
        return null;
      return yield* encode({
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
    });
    const review = Effect.fn("PermissionReviewer.review")(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      const input = yield* read(threadId, requestId);
      if (!input || input.length > 65536) return;
      const result = yield* runner.run({
        command: executable,
        args: [],
        cwd: path.dirname(executable),
        stdin: input + "\n",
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
      // The user may already have answered or switched modes while the reviewer ran.
      if ((yield* read(threadId, requestId)) !== input) return;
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
