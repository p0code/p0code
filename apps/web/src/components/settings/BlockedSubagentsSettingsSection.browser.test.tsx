import { render } from "../../../test/render";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type BlockedSubagentModel,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const environmentId = EnvironmentId.make("environment:local");
const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const claude: ServerProvider = {
  ...codex,
  instanceId: ProviderInstanceId.make("claude_work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude Work",
  enabled: false,
  models: [],
};
const oc = {
  ...codex,
  instanceId: ProviderInstanceId.make("oc-work"),
  driver: ProviderDriverKind.make("opencode"),
  displayName: "My OpenCode",
  models: [{ slug: "openrouter/vendor/free", name: "Free", isCustom: false, capabilities: null }],
};
const state = vi.hoisted(() => ({
  sourceBlocked: false,
  blocked: [] as BlockedSubagentModel[],
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    blockedSubagentModels: state.blocked,
    blockedOpenCodeSources: state.sourceBlocked ? [{ source: "openrouter", exceptions: [] }] : [],
  })) as never,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment", environmentId },
    environment: { environmentId },
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map([[environmentId, [codex, claude, oc]]]),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({ children }: { children: ReactNode }) => children) as never,
}));

import { BlockedSubagentsSettingsSection } from "./BlockedSubagentsSettingsSection";

describe("BlockedSubagentsSettingsSection", () => {
  it("shows blocks by friendly name and removes them, including one whose provider is gone", async () => {
    const stale = { providerInstanceId: ProviderInstanceId.make("gone"), model: "old" };
    const account = { providerInstanceId: codex.instanceId };
    const model = { providerInstanceId: codex.instanceId, model: "gpt-6" };
    state.blocked = [stale, account, model];
    state.updateSettings.mockReset();
    await using _screen = await render(<BlockedSubagentsSettingsSection />);

    await expect.element(page.getByText("GPT-6", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Whole account")).toBeVisible();
    await expect.element(page.getByText("Not in catalog")).toBeVisible();
    await expect
      .element(page.getByText("Nothing blocked.", { exact: false }))
      .not.toBeInTheDocument();

    await page.getByRole("button", { name: "Unblock old · gone" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [account, model],
    });
    await page.getByRole("button", { name: "Unblock GPT-6 · Codex" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [stale, account],
    });

    await page.getByRole("switch", { name: "Block Codex for subagents" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [stale, model],
    });
  });

  it("starts empty, blocks a model, and keeps disabled accounts folded", async () => {
    state.blocked = [];
    state.updateSettings.mockReset();
    await using _screen = await render(<BlockedSubagentsSettingsSection />);

    await expect
      .element(page.getByText("Nothing blocked. Agents can use any account or model."))
      .toBeVisible();

    const claudeSwitch = page.getByRole("switch", { name: "Block Claude Work for subagents" });
    await expect.element(claudeSwitch).not.toBeInTheDocument();
    await page.getByRole("button", { name: /Show disabled accounts/ }).click();
    await claudeSwitch.click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [{ providerInstanceId: claude.instanceId }],
    });

    await page.getByRole("button", { name: "Block a model" }).click();
    await page.getByRole("option", { name: /GPT-6/ }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [{ providerInstanceId: codex.instanceId, model: "gpt-6" }],
    });
    await expect.element(page.getByRole("option", { name: /GPT-6/ })).not.toBeInTheDocument();
  });
});

it("blocks all OpenRouter accounts and allows an exact exception", async () => {
  state.blocked = [];
  state.sourceBlocked = false;
  const rule = { source: "openrouter", exceptions: [] };
  {
    await using _screen = await render(<BlockedSubagentsSettingsSection />);
    await page.getByRole("switch", { name: "Block OpenRouter across OpenCode accounts" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({ blockedOpenCodeSources: [rule] });
  }
  state.sourceBlocked = true;
  try {
    await using _screen = await render(<BlockedSubagentsSettingsSection />);
    await page.getByRole("button", { name: /Allowed exceptions/ }).click();
    await page.getByRole("checkbox", { name: /openrouter\/vendor\/free/ }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedOpenCodeSources: [
        {
          ...rule,
          exceptions: [{ providerInstanceId: oc.instanceId, model: "openrouter/vendor/free" }],
        },
      ],
    });
  } finally {
    state.sourceBlocked = false;
  }
});
