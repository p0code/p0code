import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { resolveScopedSettingsTargets } from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";
import { SettingsRow } from "./settingsLayout";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  models: {} as Record<string, string>,
  writable: [] as string[],
  save: vi.fn(),
}));
const codex = ProviderInstanceId.make("codex");

const environments = () =>
  Object.entries(state.settings).map(([id, settings]) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    displayUrl: null,
    connection: { phase: "connected" as const },
    serverConfig: {
      settings: settings as ServerSettings,
      environment: { capabilities: {}, platform: {} },
    },
  }));

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const useOptionalSettingsScope = (() => {
    const connectedEnvironments = environments();
    const scope = resolveSettingsScope({}, [], connectedEnvironments);
    const targets = resolveScopedSettingsTargets(scope, connectedEnvironments as never);
    return {
      scope,
      targets,
      target: targets[0],
      environments: connectedEnvironments,
      connectedEnvironments,
      groups: [],
      deviceOnly: false,
    };
  }) as never;
  return {
    ...(await original()),
    useOptionalSettingsScope,
    useSettingsScope: useOptionalSettingsScope,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: ((id: string) =>
    environments().find((environment) => environment.environmentId === id) ?? null) as never,
  readEnvironmentProviders: ((id: string) => [
    {
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: state.models[id], name: "Model", isCustom: false, capabilities: null }],
    },
  ]) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: ((_: unknown, scope: string) =>
    new Set(scope === AuthSettingsWriteScope ? state.writable : [])) as never,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.save) as never,
}));

const open = () => page.getByRole("button", { name: /Show where this value comes from/ }).click();

function reset() {
  state.writable = ["Laptop", "Studio", "Tower"];
  state.models = { Laptop: "new", Studio: "new", Tower: "old" };
  state.save.mockReset();
  state.save.mockResolvedValue(AsyncResult.success(undefined));
}

it("copies only the row's fields, and only where every environment is writable", async () => {
  reset();
  const style = DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle;
  state.settings = {
    Laptop: {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: { ...style, mode: "custom", customInstructions: "Be brief" },
    },
    Studio: DEFAULT_SERVER_SETTINGS,
  };
  const row = (
    <SettingsRow
      serverScoped
      title="Writing"
      description=""
      settingKeys={["sourceControlWritingStyle"]}
      settingField={["mode", "customInstructions"]}
    />
  );
  {
    await using _screen = await render(row);
    await open();
    // Only the environment that sets the value offers it, not the one on the default.
    await expect.element(page.getByRole("button", { name: "Apply to all" })).toBeInTheDocument();
    await page.getByRole("button", { name: "Apply to all" }).click();
    await expect.poll(() => state.save.mock.calls.length).toBe(2);
    expect(state.save).toHaveBeenCalledWith({
      environmentId: "Studio",
      input: {
        patch: {
          sourceControlWritingStyle: { mode: "custom", customInstructions: "Be brief" },
        },
      },
    });
  }
  state.writable = ["Laptop"];
  await using _screen = await render(row);
  await open();
  await expect.element(page.getByText("Be brief").or(page.getByText("Studio"))).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Apply to all" })).not.toBeInTheDocument();
});

it("skips environments that lack the model", async () => {
  reset();
  state.settings = {
    Laptop: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: codex, model: "new" },
    },
    Studio: DEFAULT_SERVER_SETTINGS,
    Tower: DEFAULT_SERVER_SETTINGS,
  };
  await using _screen = await render(
    <SettingsRow
      serverScoped
      title="Default model"
      description=""
      settingKeys={["defaultModelSelection"]}
    />,
  );
  await open();
  await page.getByRole("button", { name: "Apply to all" }).click();
  await expect
    .poll(() => state.save.mock.calls.map(([request]) => request.environmentId))
    .toEqual(["Laptop", "Studio"]);
});
