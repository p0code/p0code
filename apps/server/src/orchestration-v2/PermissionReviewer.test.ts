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
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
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
  { name: "reviews an exact Auto shell command once", model: true, allow: true },
  {
    name: "allows a loopback endpoint",
    model: true,
    url: "http://127.0.0.1:11434/v1/chat/completions",
    allow: true,
  },
  { name: "ignores a reviewer without consent", model: true, off: true, manualOnly: true },
  { name: "rechecks consent after model review", model: true, pause: true },
  { name: "checks the effective policy", model: true, cap: true, manualOnly: true },
  { name: "ignores Plan approvals", model: true, plan: true, manualOnly: true },
  { name: "requires an exact adapter match", model: true, summary: true, manualOnly: true },
  { name: "skips another turn's approvals", model: true, stale: true, manualOnly: true },
  { name: "keeps risky actions local", model: true, prompt: "git push", manualOnly: true },
  {
    name: "keeps compound commands local",
    model: true,
    prompt: "git status && echo hello",
    manualOnly: true,
  },
  {
    name: "does not send to remote HTTP",
    model: true,
    url: "http://model.example/completions",
    manualOnly: true,
  },
  {
    name: "forbids keys in URLs",
    model: true,
    url: "https://model.example/completions?key=fake",
    manualOnly: true,
  },
  { name: "ignores a changed approval after model review", model: true, changed: true },
  { name: "honors a manual answer before a model verdict", model: true, resolved: true },
  { name: "leaves an uncertain model verdict to the user", model: true, reply: "ask" },
  { name: "rejects model explanations", model: true, reply: "allow-once please" },
  { name: "rejects oversized responses", model: true, large: true },
  { name: "rejects unfinished model output", model: true, unfinished: true },
  { name: "ignores conflicting choices", model: true, multiple: true },
  { name: "ignores API errors", model: true, code: 500 },
  { name: "times out an unresponsive model", model: true, timeout: true },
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
    const calls: Array<Pick<ProcessRunInput, "stdin">> = [];
    const url = test.url ?? "https://model.example/v1/chat/completions";
    const item = {
      type: "approval_request",
      status: "waiting",
      requestKind: "command",
      requestId,
      runId: "r",
      prompt: test.prompt ?? "git status",
      exactAutoShellCommand: test.model && !test.summary,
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
      FileSystem.layerNoop({
        readFileString: () => Effect.succeed("fixture-token\n"),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const stdin =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            calls.push({ stdin });
            expect(request.headers["authorization"]).toBe("Bearer fixture-token");
            expect(request.url).toBe(url);
            expect(stdin).toContain("example/model");
            expect(stdin).not.toContain("fixture-token");
            expect(stdin).not.toContain("threadId");
            if (test.timeout) return yield* Effect.never;
            const choice = {
              finish_reason: test.unfinished ? "length" : "stop",
              message: { role: "assistant", content: test.reply ?? "allow-once" },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                {
                  choices: test.multiple ? [choice, choice] : [choice],
                  padding: test.large ? "x".repeat(4096) : "",
                },
                { status: test.code ?? 200 },
              ),
            );
          }),
        ),
      ),
      Layer.mock(ServerSettingsService)({
        managedPolicy: test.cap
          ? ({ limits: { maxRuntimeMode: "approval-required" } } as never)
          : undefined,
        getSettings: Effect.sync(() => ({
          ...DEFAULT_SERVER_SETTINGS,
          permissionReviewerEnabled: !test.off && !(test.pause && calls.length > 0),
        })),
      }),
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          P0CODE_PERMISSION_REVIEWER: test.disabled
            ? ""
            : test.model
              ? "opencode-model"
              : "/opt/reviewer",
          P0CODE_PERMISSION_REVIEWER_URL: url,
          P0CODE_PERMISSION_REVIEWER_MODEL: "example/model",
          P0CODE_PERMISSION_REVIEWER_KEY_FILE: "/protected/key",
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
            session: { id: "s", providerInstanceId: "instance" },
            item: test.changed && calls.length ? { ...item, prompt: "different" } : item,
            request: {
              kind: "command",
              providerTurnId: "turn",
              status: test.resolved && calls.length ? "resolved" : "pending",
              responseCapability: { type: "live", providerSessionId: "s" },
            },
          } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: "r", activeAttemptId: "a" }],
            providerTurns: [
              { id: "turn", runAttemptId: test.stale ? "old" : "a", status: "running" },
            ],
            attempts: [
              {
                id: "a",
                status: "running",
                providerInstanceId: "instance",
                startedModes: { ...modes, runtimeMode: test.mode ?? "auto" },
              },
            ],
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
      yield* TestClock.adjust(test.model && test.timeout ? "16 seconds" : "100 millis");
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
