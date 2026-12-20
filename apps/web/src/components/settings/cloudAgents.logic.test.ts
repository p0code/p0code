import {
  CloudAgentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type CloudAgentSummary,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  cloudAgentIsRunning,
  cloudAgentOriginLabel,
  cloudAgentStatus,
  isCloudAgentSupported,
} from "./cloudAgents.logic";

const provider = (driver: string): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make("instance-1"),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  }) as ServerProvider;

const origin = {
  driver: ProviderDriverKind.make("cursor"),
  instanceId: ProviderInstanceId.make("cursor-work"),
  accountKey: "abc123",
  accountLabel: "a@example.com",
};

describe("cloud agent logic", () => {
  it("enables only drivers with a cloud agent integration", () => {
    expect(isCloudAgentSupported(provider("cursor"))).toBe(true);
    expect(isCloudAgentSupported(provider("codex"))).toBe(false);
    expect(isCloudAgentSupported(provider("claudeAgent"))).toBe(false);
    expect(isCloudAgentSupported(provider("opencode"))).toBe(false);
    expect(isCloudAgentSupported(provider("acpRegistry"))).toBe(false);
  });

  it("labels the origin account with the instance name when present", () => {
    expect(cloudAgentOriginLabel(origin)).toContain("a@example.com");
    expect(cloudAgentOriginLabel({ ...origin, instanceDisplayName: "Cursor (work)" })).toBe(
      "Cursor (work) · a@example.com",
    );
  });

  it("prefers the run status and detects active runs", () => {
    assertStatus("RUNNING", true);
    assertStatus("CREATING", true);
    assertStatus("WAITING_FOR_BACKGROUND_WORK", true);
    assertStatus("FINISHED", false);
    assertStatus("ERROR", false);
    function assertStatus(runStatus: string | undefined, running: boolean) {
      const agent: CloudAgentSummary = {
        id: CloudAgentId.make("bc-1"),
        status: running ? "ACTIVE" : "IDLE",
        ...(runStatus ? { runStatus } : {}),
        origin,
      };
      expect(cloudAgentIsRunning(agent)).toBe(running);
      if (runStatus) expect(cloudAgentStatus(agent)).toBe(runStatus);
    }
    const archived: CloudAgentSummary = {
      id: CloudAgentId.make("bc-1"),
      status: "ARCHIVED",
      origin,
    };
    expect(cloudAgentStatus(archived)).toBe("ARCHIVED");
  });
});
