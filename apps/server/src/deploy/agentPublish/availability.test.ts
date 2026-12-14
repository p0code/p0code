import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { AGENT_PUBLISH_PROVIDERS, pickPublishAgent, publishInstanceName } from "./availability.ts";

const checkedAt = "2026-12-10T10:00:00.000Z";
const now = Date.parse(checkedAt);

const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [
    {
      slug: "claude-opus-5-5",
      name: "Opus",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const limits = (windows: ServerProviderUsageLimits["windows"]): ServerProviderUsageLimits => ({
  checkedAt,
  windows,
});

const specById = (id: string) => {
  const spec = AGENT_PUBLISH_PROVIDERS.find((candidate) => candidate.id === id);
  if (spec === undefined) throw new Error(`Missing built-in publish provider ${id}.`);
  return spec;
};
const claudeArtifacts = specById("claude-artifacts");

describe("pickPublishAgent", () => {
  it("picks the configured account's default model", () => {
    const choice = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [provider()],
      now,
    });
    expect(choice.ok).toBe(true);
    if (choice.ok) expect(choice.agent.model).toBe("claude-opus-5-5");
  });

  it("keeps publishing pinned to the chosen instance, including when it becomes unavailable", () => {
    const pinned = provider({
      instanceId: ProviderInstanceId.make("claude_school"),
      displayName: "School",
    });
    const input = {
      spec: claudeArtifacts,
      providers: [provider(), pinned],
      now,
      instanceId: pinned.instanceId,
    };
    const chosen = pickPublishAgent(input);
    expect(chosen.ok && chosen.agent.provider.instanceId).toBe(pinned.instanceId);
    const unavailable = pickPublishAgent({
      ...input,
      providers: [provider(), { ...pinned, enabled: false }],
    });
    expect(unavailable).toEqual({ ok: false, reason: "Turn on School in Settings → Providers." });
    const removed = pickPublishAgent({ ...input, providers: [provider()] });
    expect(removed.ok).toBe(false);
  });

  it("names unnamed instances distinctly so two publish accounts do not collide", () => {
    const extra = provider({ instanceId: ProviderInstanceId.make("claudeAgent_denny") });
    expect(publishInstanceName(claudeArtifacts, provider())).toBe("Claude");
    expect(publishInstanceName(claudeArtifacts, extra)).toBe("Claude Agent Denny");
    const choice = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [provider(), extra],
      now,
      instanceId: extra.instanceId,
    });
    expect(choice.ok).toBe(true);
    const disabled = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [provider(), { ...extra, enabled: false }],
      now,
      instanceId: extra.instanceId,
    });
    expect(disabled).toEqual({
      ok: false,
      reason: "Turn on Claude Agent Denny in Settings → Providers.",
    });
  });

  it("keeps same-named instances apart in stored labels", () => {
    const a = provider({ displayName: "Work" });
    const b = provider({
      instanceId: ProviderInstanceId.make("claude_work"),
      displayName: "Work",
    });
    expect(publishInstanceName(claudeArtifacts, a, [a, b])).toBe("Work (Claude Agent)");
    expect(publishInstanceName(claudeArtifacts, b, [a, b])).toBe("Work (Claude Work)");
    expect(publishInstanceName(claudeArtifacts, a)).toBe("Work");
  });

  it("says how to add a provider when none is set up", () => {
    const choice = pickPublishAgent({ spec: claudeArtifacts, providers: [], now });
    expect(choice).toEqual({
      ok: false,
      reason: "No Claude provider is set up. Add one in Settings → Providers.",
    });
  });

  it("refuses a disabled or signed-out account", () => {
    const disabled = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [provider({ enabled: false })],
      now,
    });
    expect(disabled.ok).toBe(false);
    const signedOut = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [provider({ auth: { status: "unauthenticated" } })],
      now,
    });
    expect(signedOut.ok).toBe(false);
    if (!signedOut.ok) expect(signedOut.reason).toContain("not signed in");
  });

  it("keeps the provider's actual failure for pinned and automatic selection", () => {
    for (const instanceId of [undefined, "claudeAgent"]) {
      const input = { spec: claudeArtifacts, now, instanceId };
      const unavailable = provider({ availability: "unavailable", unavailableReason: "Offline" });
      expect(pickPublishAgent({ ...input, providers: [unavailable] })).toMatchObject({
        ok: false,
        reason: "Claude: Offline",
      });
      expect(pickPublishAgent({ ...input, providers: [provider({ models: [] })] })).toMatchObject({
        ok: false,
        reason: "Claude has no model to publish with.",
      });
    }
  });

  it("refuses an account whose usage window is exhausted, and says when it refills", () => {
    const resetsAt = "2026-12-11T10:00:00.000Z";
    const choice = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [
        provider({
          usageLimits: limits([
            { id: "session", kind: "session", label: "Session", usedPercent: 100, resetsAt },
          ]),
        }),
      ],
      now,
    });
    expect(choice.ok).toBe(false);
    if (!choice.ok) {
      expect(choice.reason).toContain("usage limit");
      expect(choice.reason).toContain(resetsAt);
    }
  });

  it("uses a second instance when the first is exhausted", () => {
    const choice = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [
        provider({
          usageLimits: limits([
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: "2026-12-11T10:00:00.000Z",
            },
          ]),
        }),
        provider({
          instanceId: ProviderInstanceId.make("claudeAgent_2"),
          models: [
            {
              slug: "claude-sonnet-5-5",
              name: "Sonnet",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        }),
      ],
      now,
    });
    expect(choice.ok).toBe(true);
    if (choice.ok) {
      expect(choice.agent.provider.instanceId).toBe("claudeAgent_2");
      expect(choice.agent.model).toBe("claude-sonnet-5-5");
    }
  });

  it("uses a window that already reset", () => {
    const choice = pickPublishAgent({
      spec: claudeArtifacts,
      providers: [
        provider({
          usageLimits: limits([
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: "2026-12-09T10:00:00.000Z",
            },
          ]),
        }),
      ],
      now,
    });
    expect(choice.ok).toBe(true);
  });

  it("matches ChatGPT sites to a Codex account, not a Claude one", () => {
    const chatgptSites = specById("chatgpt-sites");
    const choice = pickPublishAgent({
      spec: chatgptSites,
      providers: [provider()],
      now,
    });
    expect(choice.ok).toBe(false);
    if (!choice.ok) expect(choice.reason).toContain("No Codex provider");
  });
});
