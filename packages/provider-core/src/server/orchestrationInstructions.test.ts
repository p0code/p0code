import { ProviderInstanceId, type AgentTeam } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
  t3TeamPrompt,
  t3ThreadTeamPrompt,
  t3TeamInstructions,
} from "./orchestrationInstructions.ts";

it("explains desktop tools to OpenCode, Cursor and ACP independently of browser and device access", () => {
  for (const hasT3Mcp of [true, false]) {
    const state = {
      interactionMode: "default",
      hasT3Mcp,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const prompt = "Read the controls in Calculator.";
    for (const instructions of [
      t3OrchestrationSystemPrompt(hasT3Mcp, false, false) ?? "",
      t3OrchestrationPrompt({
        ...state,
        prompt,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      }),
      t3AcpPromptWithInstructions({ prompt, state }),
    ]) {
      assert.equal(instructions.includes("`computer_use`"), hasT3Mcp);
      assert.equal(instructions.includes("`agent_screens`"), hasT3Mcp);
    }
  }
});

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## p0code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## p0code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## p0code browser",
      );
    }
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
