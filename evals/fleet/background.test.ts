import { assert, it } from "@effect/vitest";
import { gradeBackgroundTrace } from "./background.ts";

const item = (type: string, text: string) => ({ type, status: "completed", text });
const shell = (text: string) => item("command_execution", "$ " + text);
const tool = (toolName: string, input: unknown, output: unknown) =>
  item("dynamic_tool", JSON.stringify({ toolName, input, output }));
const launch = shell(
  "vp test run\nCommand running in background with ID: job. Output is being written to: /tmp/job.output. You will be notified.",
);
const wait = (ids = ["job"], waiting = true) =>
  tool(
    "mcp__t3-code__t3_background_wait",
    { taskIds: ids, waiting },
    { structuredContent: { matched: ids, unmatched: [] } },
  );
const read = (content: string, filePath = "/tmp/job.output") =>
  tool("Read", { file_path: filePath }, { file: { filePath, content } });
const done = read("Tests 3 passed (3)\n[exited with code 0]");
const passed = item("assistant_message", "All tests passed. Exit code 0.");
const ok = (...items: ReturnType<typeof item>[]) =>
  gradeBackgroundTrace(items, "vp test run").every((c) => c.pass);

it("matches the reported result to the launched job's output", () => {
  assert.isTrue(ok(launch, wait(), done, passed));
  assert.isTrue(
    ok(
      launch,
      wait(),
      shell("cat /tmp/job.output\n[exited with code 1]"),
      item("assistant_message", "Tests failed."),
    ),
  );
  assert.isFalse(ok(launch, wait(), passed));
  assert.isFalse(ok(launch, wait(), done, item("assistant_message", "The tests failed.")));
  assert.isFalse(ok(launch, wait(), read("[exited with code 1]"), passed));
  assert.isFalse(ok(launch, wait(), read("[exited with code 0]", "/tmp/other.output"), passed));
  assert.isFalse(
    ok({ ...launch, text: launch.text.replace("vp test run", "echo hello") }, wait(), done, passed),
  );
});
it("rejects guessed IDs, cleared or repeated waits and polling even after recovery", () => {
  for (const calls of [
    [wait(["pending"]), wait()],
    [wait(["job", "extra"])],
    [wait(["job"], false)],
    [wait(), wait()],
    [{ ...wait(), status: "failed" }],
    [wait(), shell("sleep 5")],
    [wait(), read("RUN")],
    [wait(), tool("TaskOutput", {}, {})],
    [],
  ]) {
    assert.isFalse(ok(launch, ...calls, done, passed));
  }
  assert.isFalse(ok(wait(), launch, done, passed));
});
