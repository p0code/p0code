import {
  DesktopBrowserChannel,
  type RemoteComputerDesktopEvent,
} from "../preview/DesktopBrowserChannel.ts";
import * as ComputerUse from "./toolkits/computerUse.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { expect, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2StoredEvent,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const requestIdOf = (command: Record<string, unknown>) => {
  const requestId = command.requestId;
  if (typeof requestId !== "string") throw new Error("Missing requestId");
  return requestId;
};

const environmentId = EnvironmentId.make("environment-rtc-test");
const threadId = ThreadId.make("thread-rtc-test");
const binding = { peerId: "peer-1", sessionId: "session-1", grantId: "grant-1" };

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-rtc",
  thread: {
    threadId,
    providerSessionId: "provider-session-rtc",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "rtc-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "rtc-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const interactionModeUpdated = (mode: "plan" | "default"): OrchestrationV2StoredEvent => ({
  sequence: 1,
  commandId: null,
  event: {
    type: "thread.interaction-mode-updated",
    id: EventId.make(`event:${mode}`),
    threadId,
    occurredAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    payload: McpToolAccessTestkit.idleThreadProjection(
      McpToolAccessTestkit.liveThreadShell(threadId, { interactionMode: mode }),
    ).thread,
  },
});

function setup(
  options: {
    readonly threads?: ReadonlyArray<{
      readonly id: ThreadId;
      readonly title: string;
      readonly runtimeMode?: "full-access" | "auto" | "approval-required" | "auto-accept-edits";
      readonly interactionMode?: "plan" | "default";
      readonly archived?: boolean;
      readonly activeRunId?: null;
    }>;
  } = {},
) {
  return Effect.gen(function* () {
    const remoteEvents = yield* Queue.unbounded<RemoteComputerDesktopEvent>();
    const commands = yield* Queue.unbounded<Record<string, unknown>>();
    const planEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const localComputerUse = vi.fn(() => Effect.undefined);
    const shells = new Map<
      string,
      ReturnType<typeof McpToolAccessTestkit.liveThreadShell> | null
    >();
    const listed = options.threads ?? [
      { id: threadId, title: "Agent thread" },
      { id: ThreadId.make("planner"), title: "Planner", interactionMode: "plan" as const },
      { id: ThreadId.make("limited"), title: "Limited", runtimeMode: "auto" as const },
      { id: ThreadId.make("archived"), title: "Archived", archived: true },
    ];
    for (const entry of listed) {
      const shell = McpToolAccessTestkit.liveThreadShell(entry.id, {
        runtimeMode: entry.runtimeMode ?? "full-access",
        interactionMode: entry.interactionMode ?? "default",
        ...(entry.activeRunId === undefined ? {} : { activeRunId: entry.activeRunId }),
      });
      shells.set(
        entry.id,
        entry.archived === true ? { ...shell, archivedAt: shell.createdAt } : shell,
      );
    }

    const registration = McpHttpServer.toolkitRegistration(
      ComputerUse.toolkit,
      ComputerUse.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.fromQueue(planEvents),
          listProjectThreads: () =>
            Effect.succeed(
              listed.map((entry) => ({
                id: entry.id,
                projectId: McpToolAccessTestkit.liveThreadShell(entry.id).projectId,
                title: entry.title,
                lineage: McpToolAccessTestkit.liveThreadShell(entry.id).lineage,
                settledOverride: null,
                settledAt: null,
                snoozedUntil: null,
                updatedAt: McpToolAccessTestkit.liveThreadShell(entry.id).updatedAt,
              })),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(DesktopBrowserChannel)({
          available: true,
          isShown: () => false,
          loadFailure: () => undefined,
          computerUse: localComputerUse,
          remoteComputerEvents: Stream.fromQueue(remoteEvents),
          sendRemoteComputerCommand: (command) =>
            Queue.offer(commands, command as unknown as Record<string, unknown>).pipe(
              Effect.asVoid,
            ),
        }),
      ),
    );
    const call = (args: Record<string, string>, provider = "codex") =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        return yield* server.callTool({ name: "computer_use", arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: scope.thread
              ? { ...scope.thread, providerInstanceId: ProviderInstanceId.make(provider) }
              : undefined,
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      });
    const result = (args: Record<string, string>) =>
      call(args).pipe(
        Effect.result,
        Effect.map((outcome) => JSON.stringify(outcome)),
      );
    const forkResult = (args: Record<string, string>) =>
      Effect.result(call(args)).pipe(Effect.forkChild);
    const sendEvent = (event: RemoteComputerDesktopEvent) =>
      Queue.offer(remoteEvents, event).pipe(Effect.asVoid);
    const nextCommand = () =>
      Queue.take(commands).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.map((command) => {
          if (command._tag === "None") throw new Error("Timed out waiting for desktop command");
          return command.value;
        }),
      );
    let flushCount = 0;
    const flush = Effect.fn("test.flush")(function* () {
      flushCount += 1;
      const requestId = `flush-${flushCount}`;
      yield* sendEvent({ type: "remoteComputerThreadsRequest", requestId });
      for (;;) {
        const command = yield* nextCommand();
        if (command.type === "remoteComputerThreadsResult" && command.requestId === requestId)
          return;
        if (command.type === "remoteComputerCancel") continue;
        if (command.type === "remoteComputerStepResult") continue;
        if (command.type === "remoteComputerThreadsResult") continue;
        if (
          command.type === "remoteComputerGrantResult" ||
          command.type === "remoteComputerGrantEnded"
        )
          continue;
        throw new Error(`Unexpected command while flushing: ${JSON.stringify(command)}`);
      }
    });
    return {
      registration,
      call,
      result,
      forkResult,
      sendEvent,
      nextCommand,
      flush,
      localComputerUse,
      shells,
      planEvents,
      setMode: (next: "plan" | "default") => {
        const shell = shells.get(threadId);
        if (shell) shells.set(threadId, { ...shell, interactionMode: next });
      },
    };
  });
}

it.effect("lists only local full-access/default agent threads for the viewer picker", () =>
  Effect.gen(function* () {
    const test = yield* setup();
    yield* Effect.gen(function* () {
      yield* test.sendEvent({ type: "remoteComputerThreadsRequest", requestId: "req-1" });
      const command = yield* test.nextCommand();
      expect(command).toEqual({
        type: "remoteComputerThreadsResult",
        requestId: "req-1",
        ok: true,
        message: expect.stringContaining("Choose"),
        threads: [{ threadId: "thread-rtc-test", title: "Agent thread" }],
      });
    }).pipe(Effect.provide(test.registration));
  }),
);

it.effect(
  "requires the desktop grant to choose a full-access thread and pins peer/session scopes",
  () =>
    Effect.gen(function* () {
      const test = yield* setup();
      yield* Effect.gen(function* () {
        for (const bad of [
          { threadId: "planner", requestId: "bad-plan", ...binding, grantId: "g-bad-plan" },
          { threadId: "limited", requestId: "bad-mode", ...binding, grantId: "g-bad-mode" },
          {
            threadId: "archived",
            requestId: "bad-archived",
            ...binding,
            grantId: "g-bad-archived",
          },
          { threadId: "missing", requestId: "bad-missing", ...binding, grantId: "g-bad-missing" },
        ]) {
          yield* test.sendEvent({ type: "remoteComputerGrant", ...bad });
          const command = yield* test.nextCommand();
          expect(command.type).toBe("remoteComputerGrantResult");
          expect(command.requestId).toBe(bad.requestId);
          expect(command.ok).toBe(false);
        }
        yield* test.sendEvent({
          type: "remoteComputerGrant",
          requestId: "good",
          threadId: "thread-rtc-test",
          ...binding,
        });
        expect(yield* test.nextCommand()).toMatchObject({
          type: "remoteComputerGrantResult",
          requestId: "good",
          ok: true,
        });
        const original = test.shells.get(threadId);
        if (!original) throw new Error("Missing test thread");
        test.shells.set(threadId, {
          ...original,
          providerInstanceId: ProviderInstanceId.make("codex-other"),
        });
        const refused = yield* Effect.result(test.call({ action: "snapshot" }, "codex-other"));
        test.shells.set(threadId, original);
        expect(JSON.stringify(refused)).toContain("another agent session");
        expect(test.localComputerUse).not.toHaveBeenCalled();
        const pending = yield* test.forkResult({ action: "snapshot" });
        const step = yield* test.nextCommand();
        expect(step).toMatchObject({
          type: "remoteComputerStep",
          ...binding,
          step: { action: "snapshot" },
        });
        yield* test.sendEvent({
          type: "remoteComputerStepResult",
          requestId: requestIdOf(step),
          ok: true,
          message: "c1 Button",
        });
        expect(JSON.stringify(yield* Fiber.join(pending))).toContain("c1 Button");
        expect(test.localComputerUse).not.toHaveBeenCalled();
      }).pipe(Effect.provide(test.registration));
    }),
);

it.effect("keeps Plan snapshots, denies Plan mutations and cancels a pending step on switch", () =>
  Effect.gen(function* () {
    const test = yield* setup();
    yield* Effect.gen(function* () {
      yield* test.sendEvent({
        type: "remoteComputerGrant",
        requestId: "grant",
        threadId: "thread-rtc-test",
        ...binding,
      });
      yield* test.nextCommand();
      test.setMode("plan");
      const denied = yield* test.result({ action: "press", ref: "c1" });
      expect(denied).toContain("Plan mode");
      expect(test.localComputerUse).not.toHaveBeenCalled();

      const snapshot = yield* test.forkResult({ action: "snapshot" });
      const snapshotStep = yield* test.nextCommand();
      yield* test.sendEvent({
        type: "remoteComputerStepResult",
        requestId: requestIdOf(snapshotStep),
        ok: true,
        message: "c1 Button",
      });
      expect(JSON.stringify(yield* Fiber.join(snapshot))).toContain("c1 Button");

      test.setMode("default");
      const pending = yield* test.forkResult({ action: "press", ref: "c1" });
      const step = yield* test.nextCommand();
      expect(step).toMatchObject({
        type: "remoteComputerStep",
        step: { action: "press", ref: "c1" },
      });
      test.setMode("plan");
      yield* Queue.offer(test.planEvents, interactionModeUpdated("plan"));
      const cancelled = yield* Fiber.join(pending);
      expect(JSON.stringify(cancelled)).toContain("Plan mode");
      const cancel = yield* test.nextCommand();
      expect(cancel).toMatchObject({
        type: "remoteComputerCancel",
        requestId: requestIdOf(step),
      });
      expect(yield* test.nextCommand()).toMatchObject({
        type: "remoteComputerGrantEnded",
        ...binding,
      });
      expect(yield* test.result({ action: "snapshot" })).toContain("ended");
      expect(test.localComputerUse).not.toHaveBeenCalled();
    }).pipe(Effect.provide(test.registration));
  }),
);

it.effect("revokes immediately on Stop/disconnect and never falls back to local control", () =>
  Effect.gen(function* () {
    const test = yield* setup();
    yield* Effect.gen(function* () {
      yield* test.sendEvent({
        type: "remoteComputerGrant",
        requestId: "grant",
        threadId: "thread-rtc-test",
        ...binding,
      });
      yield* test.nextCommand();
      yield* test.sendEvent({ type: "remoteComputerRevoke", ...binding });
      yield* test.flush();
      const refused = yield* test.result({ action: "snapshot" });
      expect(refused).toContain("ended");
      expect(test.localComputerUse).not.toHaveBeenCalled();

      const replacement = { peerId: "peer-1", sessionId: "session-1", grantId: "grant-2" };
      yield* test.sendEvent({
        type: "remoteComputerGrant",
        requestId: "grant-2",
        threadId: "thread-rtc-test",
        ...replacement,
      });
      yield* test.nextCommand();
      // A stale revocation for the replaced grant must not end the new one.
      yield* test.sendEvent({ type: "remoteComputerRevoke", ...binding });
      const pending = yield* test.forkResult({ action: "snapshot" });
      const step = yield* test.nextCommand();
      expect(step).toMatchObject({ type: "remoteComputerStep", ...replacement });
      yield* test.sendEvent({
        type: "remoteComputerStepResult",
        requestId: requestIdOf(step),
        ok: false,
        message: "The user declined.",
      });
      expect(JSON.stringify(yield* Fiber.join(pending))).toContain("declined");
      const ended = yield* test.result({ action: "snapshot" });
      expect(ended).toContain("ended");
      expect(test.localComputerUse).not.toHaveBeenCalled();
    }).pipe(Effect.provide(test.registration));
  }),
);

it.effect("keeps a replacement grant after late revocation of the previous grant", () =>
  Effect.gen(function* () {
    const test = yield* setup();
    yield* Effect.gen(function* () {
      for (const grantId of ["old", "new"]) {
        yield* test.sendEvent({
          type: "remoteComputerGrant",
          threadId,
          ...binding,
          grantId,
          requestId: grantId,
        });
        if (grantId === "new")
          expect(yield* test.nextCommand()).toMatchObject({
            type: "remoteComputerGrantEnded",
            grantId: "old",
          });
        expect(yield* test.nextCommand()).toMatchObject({
          type: "remoteComputerGrantResult",
          ok: true,
        });
      }
      yield* test.sendEvent({ type: "remoteComputerRevoke", ...binding, grantId: "old" });
      yield* test.flush();
      const pending = yield* test.forkResult({ action: "snapshot" });
      const step = yield* test.nextCommand();
      expect(step).toMatchObject({ type: "remoteComputerStep", grantId: "new" });
      yield* test.sendEvent({
        type: "remoteComputerStepResult",
        requestId: requestIdOf(step),
        ok: true,
        message: "new snapshot",
      });
      expect(JSON.stringify(yield* Fiber.join(pending))).toContain("new snapshot");
    }).pipe(Effect.provide(test.registration));
  }),
);
