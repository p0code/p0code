import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  resolveAgentTeam,
  type AgentTeam,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { applyServerSettingsPatch } from "./serverSettings.ts";

it("replaces rosters and options, preserves other threads, and restores inheritance", () => {
  const team: AgentTeam = {
    orchestrator: {
      providerInstanceId: ProviderInstanceId.make("test"),
      model: "small",
      options: [{ id: "reasoning", value: "high" }],
    },
    members: [],
  };
  let settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    defaultTeam: team,
    threadTeams: { a: team, b: null },
  });
  const changed: AgentTeam = {
    orchestrator: { providerInstanceId: ProviderInstanceId.make("other"), model: "different" },
    members: [],
  };
  settings = applyServerSettingsPatch(settings, {
    defaultTeam: changed,
    threadTeams: { a: changed },
  });
  expect(settings.defaultTeam).toEqual(changed);
  expect(settings.threadTeams?.a).toEqual(changed);
  expect(settings.threadTeams?.b).toBeNull();
  settings = applyServerSettingsPatch(settings, { threadTeams: { a: "default" } });
  expect(resolveAgentTeam(settings, "a")).toEqual(changed);
  // Inheriting leaves no entry behind, so the thread no longer counts as having its own choice.
  expect(Object.hasOwn(settings.threadTeams ?? {}, "a")).toBe(false);
  expect(settings.threadTeams?.b).toBeNull();
  settings = applyServerSettingsPatch(settings, { defaultTeam: null });
  expect(resolveAgentTeam(settings, "a")).toBeNull();
});
