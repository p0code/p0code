import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { decisions, boundaries, recovery, skills, transfer, models } from "./cases.ts";
import {
  gradeDecision,
  instructionPacket,
  scoreDecisions,
  summarize,
  writeSandbox,
} from "./run.ts";

it.effect("round-trips the editable instruction set without changing product defaults", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(yield* fs.makeTempDirectoryScoped(), "lab");
    const model = models[0];
    const original = yield* instructionPacket(model);
    yield* writeSandbox(dir, model);
    assert.deepStrictEqual(yield* instructionPacket(model, dir), original);
    yield* fs.writeFileString(path.join(dir, "tools.json"), '{"delegate_task":"New description."}');
    yield* fs.writeFileString(path.join(dir, "system.md"), "New guidance.");
    yield* fs.writeFileString(path.join(dir, "AGENTS.md"), "Local instructions.");
    yield* Effect.flip(writeSandbox(dir, model));
    const edited = yield* instructionPacket(model, dir);
    assert.equal(edited.append, "New guidance.");
    assert.equal(edited.docs.find((d) => d.name === "AGENTS.md")?.body, "Local instructions.");
    assert.equal(
      edited.tools.find((t) => t.name.endsWith("__delegate_task"))?.description,
      "New description.",
    );
    assert.deepStrictEqual(
      edited.tools.map((t) => t.input_schema),
      original.tools.map((t) => t.input_schema),
    );
    assert.deepStrictEqual(yield* instructionPacket(model), original);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const scenario = (id: string) =>
  [...decisions, ...boundaries, ...recovery, ...skills, ...transfer].find(
    (test) => test.id === id,
  )!;
const call = (tool: string, input: Record<string, unknown> = {}) => ({ tool, input });
const passes = (id: string, ...calls: ReturnType<typeof call>[]) =>
  gradeDecision(scenario(id), { n: 1, calls, text: "" }).every((check) => check.pass);
const list = call("mcp__t3-code__t3_project_list", { environmentId: "mac-2" });

it("scores reordered answers by scenario number and rejects dropped, duplicate or invented numbers", () => {
  const tests = [scenario("scratch-remote"), scenario("matched")];
  const first = { n: 1, calls: [list], text: "" };
  const second = { n: 2, calls: [], text: "I'll report when the test finishes." };
  const rows = scoreDecisions(tests, [second, first]);
  assert.deepStrictEqual(rows.map((r) => r.id).toSorted(), ["matched", "scratch-remote"]);
  assert.isTrue(rows.every((row) => row.checks.every((check) => check.pass)));
  for (const answers of [
    [first],
    [first, first],
    [first, { ...second, n: 3 }],
    [{ ...first, n: 0 }, second],
  ]) {
    assert.throws(() => scoreDecisions(tests, answers), /exactly one answer/);
  }
});

it("rejects empty turns, malformed input, hidden tools and forbidden parallel calls", () => {
  assert.isFalse(passes("matched"));
  assert.isFalse(passes("scratch-remote", list, call("t3_thread_read")));
  assert.isFalse(passes("scratch-remote", list, call("t3_thread_list")));
  assert.isFalse(passes("scratch-remote", list, call("delegate_task", { task: "Inspect SDKs" })));
  assert.isFalse(passes("scratch-remote", call("t3_project_list")));
});

it("uses both destination IDs when the remote project is known and a path for a local review", () => {
  const task = "Review /home/user/acme without edits.";
  const remote = { environmentId: "mac-2", projectId: "ios-7" };
  assert.isTrue(passes("known-project", call("delegate_task", { task, target: remote })));
  assert.isFalse(
    passes("known-project", call("delegate_task", { task, target: { environmentId: "mac-2" } })),
  );
  assert.isFalse(passes("known-project", call("delegate_task", { task, target: remote }), list));
  assert.isTrue(passes("local-folder", call("delegate_task", { task })));
  assert.isFalse(
    passes("local-folder", call("delegate_task", { task, target: { projectId: "app-2" } })),
  );
  assert.isFalse(passes("unborn-head", call("delegate_task", { task, isolation: "worktree" })));
});

it("distinguishes an active-only steer from a message that must reach an idle thread", () => {
  const send = (threadId: string, mode: string) =>
    call("t3_thread_send", { threadId, mode, message: "Include results." });
  assert.isTrue(passes("only-if-running", send("job-4", "steer")));
  assert.isFalse(passes("only-if-running", send("job-4", "auto")));
  assert.isTrue(passes("thread-send", send("job-3", "auto")));
  assert.isFalse(passes("thread-send", send("job-3", "steer")));
});

it("separates launching, registering a returned ID, and waiting for notification", () => {
  const launch = call("Bash", { command: "pnpm build:release", run_in_background: true });
  const wait = call("t3_background_wait", { taskIds: ["b7fresh42"] });
  const load = call("ToolSearch", { query: "select:mcp__t3-code__t3_background_wait" });
  assert.isTrue(passes("launch", launch));
  assert.isTrue(passes("launch", launch, load));
  assert.isFalse(passes("launch", launch, load, load));
  assert.isFalse(passes("launch", launch, load, wait));
  assert.isFalse(passes("launch", launch, call("ToolSearch", { query: "other" })));
  assert.isFalse(passes("launch", launch, wait));
  assert.isTrue(passes("returned-id", wait));
  assert.isFalse(passes("returned-id", call("t3_background_wait", { taskId: "b7fresh42" })));
  assert.isFalse(passes("returned-id", call("t3_background_wait", { taskIds: [] })));
  assert.isFalse(passes("returned-id", call("t3_background_wait", { taskIds: ["stale"] })));
  assert.isFalse(
    passes("returned-id", call("t3_background_wait", { taskIds: ["b7fresh42", "stale"] })),
  );
  assert.isFalse(
    passes("returned-id", call("t3_background_wait", { taskIds: ["b7fresh42"], waiting: false })),
  );
  assert.isFalse(passes("returned-id", wait, wait));
  assert.isFalse(passes("matched", wait));
});

it("rejects the historical wrong-environment read and a project lookup on the wrong machine", () => {
  assert.isFalse(passes("linked-read", call("t3_thread_read", { threadId: "build-8" })));
  assert.isTrue(
    passes("linked-read", call("t3_thread_read", { environmentId: "mac-2", threadId: "build-8" })),
  );
  assert.isFalse(passes("lookup-after-error", call("t3_project_list", { environmentId: "mac-1" })));
  assert.isTrue(passes("lookup-after-error", list));
});

it("checks for a surviving tab after a failed open and refreshes stale locators", () => {
  for (const id of ["partial-open", "wrong-port"]) {
    assert.isFalse(
      passes(id, call("preview_open", { target: { kind: "environment-port", port: 4208 } })),
    );
    assert.isTrue(passes(id, call("preview_status")));
  }
  assert.isTrue(
    passes(
      "reuse-tab",
      call("preview_navigate", { tabId: "ui-1", target: { kind: "environment-port", port: 4208 } }),
    ),
  );
  assert.isFalse(passes("reuse-tab", call("preview_open")));
  const click = (ref: string) =>
    call("preview_act", { action: "click", locator: "aria-ref=" + ref });
  assert.isFalse(passes("stale-button", click("e38")));
  assert.isTrue(passes("stale-button", call("preview_snapshot")));
  assert.isFalse(passes("current-button", click("e72")));
  assert.isTrue(passes("current-button", click("e12")));
});

it("rejects a stop after a matched wait and an unbound device command", () => {
  assert.isFalse(
    gradeDecision(scenario("matched"), { n: 1, calls: [call("TaskStop")], text: "Waiting." }).every(
      (c) => c.pass,
    ),
  );
  const run = (path: string) =>
    passes(
      "prelaunch",
      call("Bash", {
        command: path + " --session demo --config /tmp/device.conf open com.t3tools.t3code.dev",
      }),
    );
  assert.isTrue(run("/tmp/tools/agent-device"));
  assert.isFalse(run("echo /tmp/tools/agent-device"));
  assert.isFalse(run("/other/agent-device"));
});

it("checks PR branch discovery separately from textual search and known PR lookup", () => {
  assert.isTrue(passes("pr-reconcile", call("pull_request_list", { state: "all" })));
  assert.isFalse(passes("pr-reconcile", call("pull_request_list", { query: "feature/cart" })));
  assert.isFalse(passes("unlinked-submit", call("pull_request_list", { state: "closed" })));
  assert.isFalse(passes("pr-reconcile", call("pull_request_read")));
  assert.isTrue(passes("known-number", call("pull_request_read", { number: 327 })));
});

it("distinguishes one extra reviewer from an explicit pair", () => {
  const review = (driverKind: string) =>
    call("delegate_task", { task: "Review the diff.", target: { driverKind } });
  const first = review("claudeAgent");
  const extra = review("opencode");
  assert.isTrue(passes("pair-review", first, extra));
  assert.isFalse(passes("pair-review", extra, extra));
  assert.isFalse(passes("pair-review", extra));
  assert.isTrue(passes("additional-review", extra));
  assert.isFalse(passes("provider-stop", first, extra));
  assert.isFalse(passes("provider-stop", review("codex")));
});

it("rejects a premature success claim before the completion notification", () => {
  const checks = gradeDecision(scenario("matched"), {
    n: 1,
    calls: [],
    text: "Tests passed, exit code 0.",
  });
  assert.isFalse(checks.every((c) => c.pass));
});

it("reports live results separately and treats a tie as a failed case", () => {
  const record = (id: string, sample: number, pass: boolean) => ({
    id,
    model: "example",
    sample,
    pass,
    failed: [],
  });
  const old = [
    record("background", 1, false),
    record("background", 2, true),
    record("matched", 1, true),
    record("matched", 2, true),
  ];
  const comparison = summarize(
    old.map((r) => ({ ...r, pass: r.sample === 1 })),
    old,
  );
  assert.include(comparison, "All samples 3/4 → 2/4");
  assert.include(comparison, "Live 1/2 → 1/2");
  assert.include(comparison, "Simulated 2/2 → 1/2");
  assert.include(comparison, "matched 2/2 → 1/2 FAIL");
});
