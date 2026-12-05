import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { AgentTeam, ServerSettings, resolveAgentTeam } from "./settings.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const team: AgentTeam = {
  orchestrator: { providerInstanceId: ProviderInstanceId.make("test"), model: "small" },
  members: [
    {
      id: "one",
      name: "Builder",
      providerInstanceId: ProviderInstanceId.make("other"),
      model: "large",
      options: [{ id: "reasoning", value: "high" }],
      whenToUse: "Implementation",
      instructions: "Run focused tests",
      runtimeMode: "inherit",
    },
  ],
};
describe("thread teams", () => {
  it("keeps old settings off, inherits defaults, and distinguishes off from default", () => {
    expect(resolveAgentTeam({}, "thread")).toBeNull();
    expect(resolveAgentTeam({ defaultTeam: team }, "thread")).toEqual(team);
    expect(
      resolveAgentTeam({ defaultTeam: team, threadTeams: { thread: null } }, "thread"),
    ).toBeNull();
    expect(
      resolveAgentTeam({ defaultTeam: team, threadTeams: { thread: "default" } }, "thread"),
    ).toEqual(team);
    expect(
      resolveAgentTeam({ defaultTeam: null, threadTeams: { thread: team } }, "thread"),
    ).toEqual(team);
  });
  it("round trips optional team settings and member options", () => {
    const decode = Schema.decodeUnknownSync(ServerSettings);
    const settings = decode({
      defaultTeam: team,
      threadTeams: { custom: team, off: null, inherited: "default" },
    });
    expect(settings.defaultTeam).toEqual(team);
    expect(settings.threadTeams?.custom).toEqual(team);
    expect(decode({}).defaultTeam).toBeUndefined();
  });
});
