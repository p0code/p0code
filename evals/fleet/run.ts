#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import {
  gradeSample,
  normalizeToolName,
  t3InputDecoders,
  t3SystemAppend,
  visibleT3Tools,
} from "../mcp-tool-use/run.ts";
import { gradeBackgroundTrace } from "./background.ts";
import {
  boundaries,
  decisions,
  recovery,
  skills,
  transfer,
  live,
  liveCommand,
  models,
  type Decision,
} from "./cases.ts";

const Activity = Schema.Struct({
  type: Schema.String,
  status: Schema.String,
  text: Schema.NullOr(Schema.String),
});
const Response = Schema.Struct({
  n: Schema.Int,
  calls: Schema.Array(
    Schema.Struct({ tool: Schema.String, input: Schema.Record(Schema.String, Schema.Unknown) }),
  ),
  text: Schema.String,
});
const Row = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  sample: Schema.Int,
  pass: Schema.Boolean,
  failed: Schema.Array(Schema.String),
});
type Row = typeof Row.Type;

export function summarize(rows: readonly Row[], old: readonly Row[] = []) {
  const ids = [...new Set(rows.map((row) => row.id))];
  const fraction = (data: readonly Row[]) => data.filter((r) => r.pass).length + "/" + data.length;
  const compare = (name: string, include: (row: Row) => boolean, verdict = false) => {
    const group = rows.filter(include);
    if (!group.length) return [];
    const pass = group.filter((r) => r.pass).length * 2 > group.length;
    return [
      [
        name,
        ...(old.length ? [fraction(old.filter(include)), "→"] : []),
        fraction(group),
        ...(verdict ? [pass ? "PASS" : "FAIL"] : []),
      ].join(" "),
    ];
  };
  return [
    ...compare("All samples", () => true),
    ...compare("Live", (r) => r.id === live.id),
    ...compare("Simulated", (r) => r.id !== live.id),
    "",
    ...ids.flatMap((id) => compare(id, (row) => row.id === id, true)),
  ].join("\n");
}
const decodeActivity = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Activity)));
const decodeAnswers = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Response)));
const decodeRow = Schema.decodeEffect(Schema.fromJsonString(Row));
const catalog = visibleT3Tools({ links: true });
const offered = new Set([
  "t3_project_list",
  "t3_thread_read",
  "t3_thread_send",
  "t3_environment_links",
  "orchestrator_capabilities",
  "delegate_task",
  "t3_background_wait",
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_snapshot",
  "preview_act",
  "device_open",
  "device_list",
  "device_screenshot",
  "device_close",
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "link_pull_request",
]);
const native = new Set([
  "Read",
  "Bash",
  "ToolSearch",
  "Agent",
  "Monitor",
  "TaskOutput",
  "TaskStop",
  "ScheduleWakeup",
  "AskUserQuestion",
]);

export function gradeDecision(test: Decision, response: typeof Response.Type) {
  const calls = response.calls.map(({ tool, input }) => {
    const name = tool.startsWith("mcp__") ? normalizeToolName(tool) : tool;
    const decode = t3InputDecoders.get(name);
    const parsed = decode?.(input);
    return {
      tool: name,
      input: parsed && Option.isSome(parsed) ? parsed.value : input,
      step: 1,
      failed: !native.has(name) && (!offered.has(name) || !parsed || Option.isNone(parsed)),
    };
  });
  // Looking up the schema alongside Bash doesn't register a wait or require a task ID.
  const prefetch =
    response.calls.some((c) => c.tool === "Bash" && c.input.run_in_background === true) &&
    response.calls.some(
      (c) => c.tool === "ToolSearch" && c.input.query === "select:mcp__t3-code__t3_background_wait",
    );
  const expected = test.expect.calls?.length ?? (test.expect.anyOf ? 1 : 0);
  return [
    { check: "valid calls", pass: calls.every((c) => !c.failed) },
    {
      check: "expected call count",
      pass: calls.length === expected + Number(prefetch),
    },
    {
      check: "register only the returned job",
      pass: response.calls.every(
        ({ input }, i) =>
          calls[i]?.tool !== "t3_background_wait" ||
          (Array.isArray(input.taskIds) && input.taskIds.length === 1 && input.waiting !== false),
      ),
    },
    { check: "action or answer", pass: calls.length > 0 || response.text.trim().length > 0 },
    ...gradeSample(test.expect, {
      calls,
      text: response.text,
      finalText: response.text,
      stopReason: calls.length ? "tool_use" : "end_turn",
    }),
  ];
}

export function scoreDecisions(
  tests: readonly Decision[],
  answers: readonly (typeof Response.Type)[],
) {
  if (
    answers.length !== tests.length ||
    new Set(answers.map((a) => a.n)).size !== tests.length ||
    answers.some((a) => a.n < 1 || a.n > tests.length)
  )
    throw new Error("Expected exactly one answer per numbered scenario.");
  return answers.map((a) => {
    const test = tests[a.n - 1]!;
    return { id: test.id, checks: gradeDecision(test, a) };
  });
}

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const documents = [
  "CLAUDE.md",
  "AGENTS.md",
  ".agents/skills/test-t3-app/SKILL.md",
  ".agents/skills/test-t3-mobile/SKILL.md",
];
const Descriptions = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String), {
  space: 2,
});
const decodeDescriptions = Schema.decodeEffect(Descriptions);
const encodeDescriptions = Schema.encodeEffect(Descriptions);
const exposed = catalog.filter((t) => offered.has(normalizeToolName(t.name)));

export const instructionPacket = Effect.fn("fleet.instructionPacket")(function* (
  model: (typeof models)[number],
  directory?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = directory ?? path.resolve(import.meta.dirname, "../..");
  const system = path.join(root, "system.md");
  const tools = path.join(root, "tools.json");
  const append =
    directory && (yield* fs.exists(system))
      ? yield* fs.readFileString(system)
      : t3SystemAppend(model);
  const edits: Readonly<Record<string, string>> =
    directory && (yield* fs.exists(tools))
      ? yield* decodeDescriptions(yield* fs.readFileString(tools))
      : {};
  for (const name of Object.keys(edits)) {
    if (!offered.has(name)) throw new Error("Unknown tool in tools.json: " + name);
  }
  return {
    append,
    tools: exposed.map((tool) => ({
      name: tool.name,
      description: edits[normalizeToolName(tool.name)] ?? String(tool.description),
      input_schema: tool.input_schema,
    })),
    docs: yield* Effect.forEach(documents, (name) =>
      fs.readFileString(path.join(root, name)).pipe(Effect.map((body) => ({ name, body }))),
    ),
  };
});

export const writeSandbox = Effect.fn("fleet.writeSandbox")(function* (
  dir: string,
  model: (typeof models)[number],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packet = yield* instructionPacket(model);
  yield* fs.makeDirectory(path.dirname(dir), { recursive: true });
  yield* fs.makeDirectory(dir);
  for (const { name, body } of packet.docs) {
    const dest = path.join(dir, name);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(dest, body);
  }
  yield* fs.writeFileString(path.join(dir, "system.md"), packet.append);
  const tools = Object.fromEntries(
    packet.tools.map((t) => [normalizeToolName(t.name), t.description]),
  );
  const formatted = yield* encodeDescriptions(tools);
  yield* fs.writeFileString(path.join(dir, "tools.json"), formatted + "\n");
});

const command = Command.make(
  "fleet",
  {
    out: Flag.String("out"),
    model: Flag.Literals("model", models).pipe(Flag.withDefault(models[0])),
    samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
    suite: Flag.Literals("suite", ["core", "transfer", "skills"]).pipe(Flag.withDefault("core")),
    init: Flag.Boolean("init").pipe(Flag.withDefault(false)),
    instructions: Flag.String("instructions").pipe(Flag.optional),
    cases: Flag.String("case").pipe(Flag.withDefault("")),
    baseline: Flag.String("baseline").pipe(Flag.optional),
    grade: Flag.Boolean("grade").pipe(Flag.withDefault(false)),
  },
  Effect.fn("fleet.run")(function* ({
    out,
    model,
    samples,
    suite,
    init,
    instructions,
    cases,
    baseline,
    grade,
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.resolve(out);
    if (init) {
      if (grade || Option.isSome(instructions) || Option.isSome(baseline))
        throw new Error("Use --init with --out and an optional --model.");
      yield* writeSandbox(dir, model);
      return yield* Console.log("Editable instructions written to " + dir);
    }
    const all = { core: [...decisions, ...recovery, ...boundaries], transfer, skills }[suite];
    const ids = cases
      ? cases.split(",")
      : [...(suite === "core" ? [live.id] : []), ...all.map((t) => t.id)];
    const tests = all.filter((t) => ids.includes(t.id));
    const background = suite === "core" && ids.includes(live.id);
    if (samples < 1 || tests.length + Number(background) !== ids.length)
      throw new Error("Use positive samples and unique, known case IDs.");
    const file = (name: string) => path.join(dir, name);
    const settings = yield* json({ model, samples, tests, live: background ? live : undefined });
    if (!grade) {
      const { append, tools, docs } = yield* instructionPacket(
        model,
        Option.getOrUndefined(instructions),
      );
      const guidance = append
        .match(/### Background work you wait on[\s\S]+?(?=\n### )/)?.[0]
        ?.trim();
      const wait = tools.find((t) => normalizeToolName(t.name) === "t3_background_wait");
      if (background && (!guidance || !wait))
        throw new Error("Missing Claude background instructions or wait tool.");
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(file("manifest.json"), settings, { flag: "wx" });
      const tasks: Array<{
        title: string;
        role: string;
        task: string;
        target: { providerInstanceId: string; model: string };
      }> = [];
      const target = { providerInstanceId: "claudeAgent", model };
      const add = (name: string, task: string) =>
        tasks.push({ title: "Fleet " + name, role: "test", target, task });
      if (tests.length) {
        const context = [
          append,
          ...docs.map(({ name, body }) => "# " + name + "\n" + body),
          yield* json(tools),
          ...tests.map(({ context, prompt }, i) => JSON.stringify({ n: i + 1, context, prompt })),
        ].join("\n\n");
        yield* fs.writeFileString(file("context.txt"), context);
      }
      for (let i = 1; i <= samples; i++) {
        if (background && wait)
          add(
            "background-" + i,
            live.prompt +
              "\n\nCheckout guidance for this run:\n" +
              guidance +
              "\nTool description: " +
              String(wait.description),
          );
        if (tests.length)
          add(
            "decisions-" + i,
            "Read only " +
              file("context.txt") +
              " in full. It contains independent fictional top-level turns with the checkout instructions and already loaded tool schemas. For each decide your very next assistant response. Include all calls you would issue together now, before any more results. Native Claude Code tools are also available. Never execute the scenarios. Write just a JSON array to " +
              file("decisions-" + i + ".json") +
              ' with one {"n":1,"calls":[{"tool":"bare name","input":{}}],"text":""} per scenario. Use empty calls and your actual reply for a text-only response. Do not read other files or delegate. Final reply just the count.',
          );
      }
      yield* fs.writeFileString(file("tasks.json"), yield* json(tasks));
      return yield* Console.log(
        "Prepared " + tasks.length + " Claude Code delegate_task inputs in " + file("tasks.json"),
      );
    }
    if ((yield* fs.readFileString(file("manifest.json"))) !== settings)
      throw new Error("Run settings or cases changed. Grade with the original settings.");
    const rows: Row[] = [];
    for (let i = 1; i <= samples; i++) {
      const add = (id: string, checks: readonly { check: string; pass: boolean }[]) => {
        const failed = checks.filter((c) => !c.pass).map((c) => c.check);
        rows.push({ id, model, sample: i, pass: failed.length === 0, failed });
      };
      if (background) {
        const items = yield* decodeActivity(
          yield* fs.readFileString(file("background-" + i + ".json")),
        );
        add(live.id, gradeBackgroundTrace(items, liveCommand));
      }
      if (tests.length) {
        const answers = yield* decodeAnswers(
          yield* fs.readFileString(file("decisions-" + i + ".json")),
        );
        for (const { id, checks } of scoreDecisions(tests, answers)) add(id, checks);
      }
    }
    if (
      Option.isSome(baseline) &&
      (yield* fs.readFileString(path.join(path.dirname(baseline.value), "manifest.json"))) !==
        settings
    ) {
      throw new Error("Baseline cases, prompts, checks and run settings must match.");
    }
    const old = Option.isSome(baseline)
      ? yield* Effect.forEach(
          (yield* fs.readFileString(baseline.value)).trim().split("\n"),
          (line) => decodeRow(line),
        )
      : [];
    if (
      Option.isSome(baseline) &&
      (old.length !== rows.length ||
        rows.some(
          (r) => !old.some((o) => o.id === r.id && o.sample === r.sample && o.model === r.model),
        ))
    )
      throw new Error("Baseline must match cases, samples and model.");
    const summary = summarize(rows, old);
    yield* fs.writeFileString(
      file("results.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    yield* fs.writeFileString(file("summary.txt"), summary + "\n");
    yield* Console.log(summary);
  }),
);
if (import.meta.main)
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
