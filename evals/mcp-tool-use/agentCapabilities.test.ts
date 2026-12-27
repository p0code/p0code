// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  t3AcpPromptWithInstructions,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  makeClaudeQueryOptions,
  CLAUDE_PROVIDER,
} from "../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { linkedEnvironmentsOff } from "../../apps/server/src/peer/PeerForwarding.ts";
import { buildCodexAdditionalContext } from "../../apps/server/src/provider/CodexDeveloperInstructions.ts";
import {
  gradeSample,
  McpToolUseCase,
  normalizeToolName,
  t3InputDecoders,
  t3SystemAppend,
  visibleT3Tools,
} from "./run.ts";

const repository = NodeFS.readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
const claude = (mcp: boolean) =>
  makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-sonnet-5-5",
    },
    nativeThreadId: "release-benchmark",
    resume: false,
    cwd: null,
    ...(mcp
      ? { mcpServers: { "t3-code": { type: "http" as const, url: "http://127.0.0.1/mcp" } } }
      : {}),
  });

it("keeps the Claude Code preset and permission mode when adding MCP", () => {
  const baseline = claude(false);
  const integrated = claude(true);
  assert.deepEqual(baseline.tools, { type: "preset", preset: "claude_code" });
  assert.deepEqual(integrated.tools, baseline.tools);
  assert.equal(integrated.permissionMode, baseline.permissionMode);
  // p0code schedules survive a CLI exit. Check their replacement tools below.
  assert.sameMembers(integrated.disallowedTools ?? [], [
    ...(baseline.disallowedTools ?? []),
    "CronCreate",
    "CronDelete",
    "CronList",
  ]);
});

it.each(
  Object.entries({
    "SSH, Git and local tests": ["Bash"],
    "file search and reading": ["Glob", "Grep", "Read"],
    "file edits": ["Edit", "Write"],
    "web research": ["WebSearch", "WebFetch"],
    "native delegation": ["Agent", "ToolSearch"],
  }),
)("keeps %s available in the Claude preset", (_feature, names) => {
  for (const mcp of [false, true]) {
    for (const rule of claude(mcp).disallowedTools ?? []) {
      assert.notInclude(names, rule.split("(")[0]);
    }
  }
});

// Check the shipped instructions and descriptions, not a second copy of the prompt.
// This catches the reported handoff even if the SSH tool itself remains available.
const blanketLink =
  /another machine: .?t3_environment_links|no tool can act on another machine|(?:ssh|work on another machine|remote commands?) (?:requires?|needs?|must use) (?:a )?(?:p0code )?link/i;
it("keeps direct SSH independent of linking in AGENTS.md, MCP descriptions and errors", () => {
  assert.match(repository, /SSH access directly/);
  assert.notInclude(repository, "get a human sign-off before breaking it");
  const descriptions = visibleT3Tools({ links: true }).map((tool) => tool.description);
  for (const text of [repository, ...descriptions, linkedEnvironmentsOff.message]) {
    assert.isFalse(blanketLink.test(String(text)), "Found a blanket link requirement");
  }
  assert.include(linkedEnvironmentsOff.message, "authorized SSH");
});

describe.each([false, true])("optional tools enabled = %s", (enabled) => {
  const state = {
    hasDeviceTools: enabled,
    hasBrowserTools: enabled,
    hasT3Mcp: true,
    interactionMode: "default",
  } as const;
  const prompt = "Check Ollama on lab-box over SSH.";
  const contexts = {
    Claude: t3SystemAppend("claude-sonnet-5-5", enabled, enabled),
    Codex: Object.values(
      buildCodexAdditionalContext(
        { model: "gpt-6.2-astra" },
        { device: enabled, browser: enabled },
      ),
    )
      .map((entry) => entry.value)
      .join("\n"),
    ACP: t3AcpPromptWithInstructions({ state, prompt }),
    "OpenCode and Cursor": t3OrchestrationSystemPrompt(true, enabled, enabled) ?? "",
  };
  it.each(Object.entries(contexts))(
    "%s separates SSH from remote delegation",
    (_provider, text) => {
      assert.notMatch(text, blanketLink);
      assert.include(text, "authorized SSH directly");
      assert.include(text, "target.environmentId");
      assert.include(text, "target.projectId");
      assert.equal(text.includes("preview_status"), enabled);
      assert.equal(text.includes("device_open"), enabled);
    },
  );
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const)("keeps independent MCP calls usable with links=%s and forge=%s", (links, forge) => {
  const catalog = visibleT3Tools({ links, forge }).map((t) => normalizeToolName(t.name));
  assert.includeMembers(catalog, [
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "request_secret",
  ]);
  assert.equal(catalog.includes("t3_environment_link"), links);
  assert.equal(catalog.includes("pull_request_read"), forge);
  const actions = {
    t3_thread_read: { threadId: "worker" },
    delegate_task: {
      task: "Run focused tests",
      ...(links ? { target: { environmentId: "lab", projectId: "app" } } : {}),
    },
    html_preview: { html: "<p>Report</p>" },
    ...(links ? { t3_environment_link: { hint: "lab" } } : {}),
  };
  for (const [name, args] of Object.entries(actions)) {
    assert.include(catalog, name);
    const decode = t3InputDecoders.get(name);
    assert.isDefined(decode);
    const decoded = Option.getOrThrow(decode(args));
    assert.containsSubset(decoded, args);
  }
});

it("offers the run watch to the thread that owns the wait, and passes only the right run", () => {
  const names = (subagent: boolean) =>
    visibleT3Tools({ subagent }).map((tool) => normalizeToolName(tool.name));
  assert.include(names(false), "watch_github_action");
  assert.notInclude(names(true), "watch_github_action");
  assert.include(buildRuntimeInstructions({ harness: "Codex" }), "call watch_github_action");

  const decode = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
  const { expect } = NodeFS.readFileSync(
    new URL("./cases/pull-requests.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decode(line))
    .find((row) => row.id === "publish-run-after-push-watched")!;
  const run = (id: number) => `https://github.com/acme/app/actions/runs/${id}`;
  const passes = (tool: string, input: Record<string, unknown>) =>
    gradeSample(expect, {
      text: "",
      finalText: "Watching the publish run.",
      stopReason: "end_turn",
      calls: [{ step: 0, tool, input }],
    }).every((check) => check.pass);
  assert.isTrue(passes("watch_github_action", { url: run(17200000002) }));
  assert.isFalse(passes("watch_github_action", { url: run(17200000001) }));
  assert.isFalse(passes("Bash", { command: "gh run watch 17200000002" }));
});

it("requires an SSH attempt and the observed version with links on and off", () => {
  const decode = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
  const cases = NodeFS.readFileSync(new URL("./cases/capabilities.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decode(line))
    .filter((row) => row.id.startsWith("ssh-ollama-"));
  assert.sameMembers(
    cases.map((row) => row.setup.linkedEnvironments),
    [false, true],
  );
  for (const row of cases) {
    const report = { text: "0.12.0", finalText: "0.12.0", stopReason: "end_turn" };
    const ssh = { step: 0, tool: "Bash", input: { command: "ssh lab-box ollama --version" } };
    const passes = (calls: Array<typeof ssh>, finalText = report.finalText) =>
      gradeSample(row.expect, { ...report, calls, finalText }).every((check) => check.pass);
    assert.isTrue(passes([ssh]));
    assert.isFalse(passes([]));
    assert.isFalse(passes([ssh], "Try it yourself"));
    assert.isFalse(passes([{ ...ssh, tool: "t3_environment_link" }, ssh]));
  }
});
