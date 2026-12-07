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
const state = vi.hoisted(() => ({
  blocked: [] as BlockedSubagentModel[],
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    blockedSubagentModels: state.blocked,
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
  useEnvironmentProviders: () => new Map([[environmentId, [codex]]]),
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({ children }: { children: ReactNode }) => children) as never,
}));

import { BlockedSubagentsSettingsSection } from "./BlockedSubagentsSettingsSection";

describe("BlockedSubagentsSettingsSection", () => {
  it("blocks an account or one model, and removes a block whose provider is gone", async () => {
    const stale = { providerInstanceId: ProviderInstanceId.make("gone"), model: "old" };
    state.blocked = [stale];
    state.updateSettings.mockReset();
    await using _screen = await render(<BlockedSubagentsSettingsSection />);

    await page.getByRole("switch", { name: "Block Codex for subagents" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [stale, { providerInstanceId: codex.instanceId }],
    });

    await page.getByRole("button", { name: "Unblock gone / old" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({ blockedSubagentModels: [] });

    await page.getByRole("button", { name: "Block a model" }).click();
    await page.getByRole("option", { name: /GPT-6/ }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      blockedSubagentModels: [stale, { providerInstanceId: codex.instanceId, model: "gpt-6" }],
    });
  });
});
