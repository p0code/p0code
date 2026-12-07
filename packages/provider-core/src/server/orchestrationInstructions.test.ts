import { ProviderInstanceId, type AgentTeam } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
  t3TeamPrompt,
  t3ThreadTeamPrompt,
  t3TeamInstructions,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("thread team instructions", () => {
  const team: AgentTeam = {
    orchestrator: { providerInstanceId: ProviderInstanceId.make("coordinator"), model: "small" },
    members: [
      {
        id: "builder",
        name: "Builder",
        providerInstanceId: ProviderInstanceId.make("worker"),
        model: "large",
        options: [{ id: "reasoning", value: "high" }],
        runtimeMode: "approval-required",
        whenToUse: "Hard tasks",
        instructions: "Run focused tests",
      },
    ],
  };
  it("carries exact delegate targets, options, access and instructions every turn", () => {
    const text = t3TeamInstructions(team);
    assert.include(text, "delegate_task");
    assert.include(text, "parallel");
    assert.include(
      text,
      JSON.stringify({
        providerInstanceId: "worker",
        model: "large",
        options: [{ id: "reasoning", value: "high" }],
      }),
    );
    assert.include(text, "Run focused tests");
    assert.include(text, '"runtimeMode":"approval-required"');
    assert.include(t3TeamPrompt("First", team), text);
    assert.include(t3TeamPrompt("Following turn", team), text);
    const changed = { ...team, members: [] };
    assert.notInclude(t3TeamPrompt("Next", changed), "worker");
  });
  it("revokes old team guidance when disabled and preserves native slash commands", () => {
    assert.include(t3TeamPrompt("Continue", null), "Disregard any earlier team roster");
    assert.equal(t3TeamPrompt("/compact", team), "/compact");
  });
  it("sends the off notice only to threads that opted out", () => {
    const base = { threadId: "a", delegated: false, hasT3Mcp: true };
    // A saved global "off" or an inherited default must not tag every message.
    assert.equal(t3ThreadTeamPrompt("Hi", { ...base, settings: { defaultTeam: null } }), "Hi");
    assert.equal(
      t3ThreadTeamPrompt("Hi", {
        ...base,
        settings: { defaultTeam: null, threadTeams: { a: "default" } },
      }),
      "Hi",
    );
    assert.include(
      t3ThreadTeamPrompt("Hi", {
        ...base,
        settings: { defaultTeam: team, threadTeams: { a: null } },
      }),
      "The thread team is off",
    );
    assert.include(
      t3ThreadTeamPrompt("Hi", { ...base, settings: { defaultTeam: team } }),
      "Builder",
    );
  });
  it("leaves delegated children and providers without p0code tools alone", () => {
    const settings = { defaultTeam: team, threadTeams: { a: null } };
    assert.equal(
      t3ThreadTeamPrompt("Hi", { settings, threadId: "b", delegated: true, hasT3Mcp: true }),
      "Hi",
    );
    assert.equal(
      t3ThreadTeamPrompt("Hi", { settings, threadId: "b", delegated: false, hasT3Mcp: false }),
      "Hi",
    );
    assert.equal(
      t3ThreadTeamPrompt("Hi", { settings, threadId: "a", delegated: false, hasT3Mcp: false }),
      "Hi",
    );
  });
});
