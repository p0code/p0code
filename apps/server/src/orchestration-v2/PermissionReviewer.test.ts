import { ServerSettingsService } from "../serverSettings.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  RuntimeRequestId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProcessRunner, type ProcessRunInput } from "../processRunner.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { layer } from "./PermissionReviewer.ts";

const threadId = ThreadId.make("thread");
const requestId = RuntimeRequestId.make("request");
const modes = { runtimeMode: "auto", interactionMode: "default" };
const cases = [
  { name: "respects disabled settings", off: true, manualOnly: true },
  { name: "ignores a verdict after disabling the reviewer", pause: true },
  { name: "allows once even with two notifications", allow: true },
  { name: "leaves unclear responses pending", reply: "allow-once or ask" },
  { name: "ignores failed reviewers", code: 1 },
  { name: "ignores timeouts", timeout: true },
  { name: "respects an earlier manual answer", resolved: true },
  { name: "ignores changed prompts", changed: true },
  { name: "skips supervised turns", mode: "approval-required", manualOnly: true },
  { name: "skips plan mode", plan: true, manualOnly: true },
  { name: "protects manual provider checks", manual: true, manualOnly: true },
  { name: "protects push hooks", hooks: true, manualOnly: true },
  { name: "protects explicit ask rules", ask: true, manualOnly: true },
  { name: "requires host opt-in", disabled: true, manualOnly: true },
];
it.effect.each(cases)("$name", (test) =>
  Effect.gen(function* () {
    const commands: unknown[] = [];
    const calls: ProcessRunInput[] = [];
    const item = {
      type: "approval_request",
      status: "waiting",
      requestKind: "command",
      requestId,
      runId: "r",
      prompt: "git status",
      manualReviewOnly: test.manual,
      pushHooks: test.hooks ? {} : undefined,
      fullAccessOverride: test.ask ? "ask_rule" : undefined,
    };
    const event = {
      threadId,
      type: "runtime-request.updated",
      payload: { id: requestId, status: "pending" },
    } as unknown as OrchestrationV2DomainEvent;
    const services = Layer.mergeAll(
      NodePath.layer,
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.sync(() => ({
          ...DEFAULT_SERVER_SETTINGS,
          permissionReviewerEnabled: !test.off && !(test.pause && calls.length > 0),
        })),
      }),
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          P0CODE_PERMISSION_REVIEWER: test.disabled ? "" : "/opt/reviewer",
        }),
      ),
      Layer.mock(OrchestratorV2)({
        streamDomainEvents: Stream.make(event, event),
        getThreadShell: () =>
          Effect.succeed({ ...modes, interactionMode: test.plan ? "plan" : "default" } as never),
        dispatch: (cmd) => {
          commands.push(cmd);
          return Effect.succeed({} as never);
        },
      }),
      Layer.mock(ProjectionStoreV2)({
        getRuntimeResponseContext: () =>
          Effect.succeed({
            node: { runId: "r" },
            item: test.changed && calls.length ? { ...item, prompt: "different" } : item,
            request: {
              kind: "command",
              status: test.resolved && calls.length ? "resolved" : "pending",
              responseCapability: { type: "live", providerSessionId: "s" },
            },
          } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: "r", activeAttemptId: "a" }],
            attempts: [{ id: "a", startedModes: { ...modes, runtimeMode: test.mode ?? "auto" } }],
          } as never),
      }),
      Layer.mock(ProcessRunner)({
        run: (input) => {
          calls.push(input);
          return Effect.succeed({
            stdout: test.reply ?? "allow-once\n",
            code: test.code ?? 0,
            timedOut: test.timeout,
          } as never);
        },
      }),
    );
    yield* Effect.gen(function* () {
      yield* Layer.build(layer);
      yield* TestClock.adjust("100 millis");
      expect(calls).toHaveLength(test.manualOnly ? 0 : 1);
      if (!test.manualOnly) expect(calls[0]?.stdin).toContain("git status");
      expect(commands).toHaveLength(test.allow ? 1 : 0);
      if (test.allow)
        expect(commands[0]).toMatchObject({
          threadId,
          requestId,
          type: "runtime-request.respond",
          decision: "accept",
        });
    }).pipe(Effect.provide(services), Effect.scoped);
  }),
);
