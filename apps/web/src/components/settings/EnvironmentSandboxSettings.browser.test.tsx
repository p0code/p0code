import { render } from "../../../test/render";
import {
  AuthDeployOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";

const environmentId = EnvironmentId.make("environment:remote");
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
  models: [],
  slashCommands: [],
  skills: [],
};

const state = vi.hoisted(() => ({
  runner: false,
  runCode: vi.fn(),
  phase: "connected",
  mode: "full-access" as string,
  scopes: new Set<string>(),
  policy: undefined as unknown,
  update: vi.fn(),
  dockerQuery: vi.fn(),
}));

function setup(overrides: { mode?: RuntimeMode; scopes?: string[]; policy?: unknown } = {}) {
  state.phase = "connected";
  state.runner = false;
  state.runCode.mockReset();
  state.mode = overrides.mode ?? "full-access";
  state.scopes = new Set(overrides.scopes ?? [AuthSettingsWriteScope, AuthDeployOperateScope]);
  state.policy = overrides.policy;
  state.update.mockReset();
  state.dockerQuery.mockReset().mockReturnValue({
    data: { engine: { available: true, version: "28.1", enabled: false, message: null }, apps: [] },
    error: null,
  });
}

vi.mock(import("../../state/server"), async (original) => {
  const server = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...server,
    serverEnvironment: {
      ...server.serverEnvironment,
      runSandboxCode: {
        ...server.serverEnvironment.runSandboxCode,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.runCode }));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    environmentId,
    connection: { phase: state.phase },
    serverConfig: {
      environment: {
        capabilities: { codeSandboxes: state.runner },
        platform: { os: "linux", arch: "x64" },
      },
      settings: { ...DEFAULT_SERVER_SETTINGS, defaultRuntimeMode: state.mode },
      managedPolicy: state.policy,
    },
  })) as never,
  useEnvironmentProviders: () => new Map([[environmentId, [codex]]]),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_id, scope) => state.scopes.has(scope),
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: () => state.update,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: state.dockerQuery as never,
}));

import { EnvironmentSandboxSettings } from "./EnvironmentSandboxSettings";

it("shows the sandbox is off and saves a stricter default", async () => {
  setup();
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);

  await expect.element(page.getByText("Sandbox off")).toBeVisible();
  await page.getByRole("combobox", { name: "Default permissions" }).click();
  await page.getByRole("option", { name: /Supervised/ }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    defaultRuntimeMode: "approval-required",
  });
});

it("contacts Docker only when asked", async () => {
  setup({ mode: "auto" });
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);

  await expect.element(page.getByText("Workspace write requested")).toBeVisible();
  expect(state.dockerQuery).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Check Docker" }).click();
  await expect.element(page.getByText("Docker 28.1 is running on this environment.")).toBeVisible();
});

it("stays read-only without settings and deploy permission", async () => {
  setup({ scopes: [] });
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);

  await expect.element(page.getByText("Sandbox off")).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Default permissions", includeHidden: true }))
    .toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Check Docker" })).not.toBeInTheDocument();
});

it("blocks modes above an administrator's limit", async () => {
  setup({
    mode: "approval-required",
    policy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto-accept-edits" },
    },
  });
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);

  await page.getByRole("combobox", { name: "Default permissions" }).click();
  await expect
    .element(page.getByRole("option", { name: /Full access/ }))
    .toHaveAttribute("aria-disabled", "true");
});

it("requires a fresh charge approval for each Boat run and keeps it out of local runs", async () => {
  setup();
  state.runner = true;
  state.dockerQuery.mockReturnValue({
    data: {
      defaultProvider: "local",
      boatConfigured: true,
      organizationConfigured: true,
      organizationOnly: false,
    },
    error: null,
  });
  state.runCode.mockResolvedValue({
    _tag: "Success",
    value: { provider: "boat", stdout: "42", stderr: "", exitCode: 0, truncated: false },
  });
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);
  await page.getByRole("button", { name: "Run code" }).click();
  const dialog = page.getByRole("dialog", { name: "Code sandbox" });
  const provider = dialog.getByRole("combobox", { name: "Sandbox provider" });
  const run = dialog.getByRole("button", { name: "Run", exact: true });
  await provider.click();
  await page.getByRole("option", { name: "Boat" }).click();
  const code = "console.log(42)";
  await dialog.getByRole("textbox", { name: "Code" }).fill(code);
  await expect.element(run).toBeDisabled();
  await dialog.getByRole("checkbox").click();
  await run.click();
  await expect.element(dialog.getByText("42", { exact: true })).toBeVisible();
  expect(state.runCode).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { provider: "boat", allowPaid: true, language: "javascript", code },
  });
  await expect.element(run).toBeDisabled();
  await provider.click();
  await page.getByRole("option", { name: "Local container" }).click();
  await run.click();
  expect(state.runCode).toHaveBeenLastCalledWith({
    environmentId,
    input: { provider: "local", language: "javascript", code },
  });
});

it("keeps organization-only execution locked when the host has no context", async () => {
  setup();
  state.runner = true;
  state.dockerQuery.mockReturnValue({
    data: {
      defaultProvider: "organization",
      organizationOnly: true,
      boatConfigured: true,
      organizationConfigured: false,
    },
    error: null,
  });
  await using _screen = await render(<EnvironmentSandboxSettings environmentId={environmentId} />);
  await page.getByRole("button", { name: "Run code" }).click();
  await expect.element(page.getByRole("combobox", { name: "Sandbox provider" })).toBeDisabled();
  await page.getByRole("textbox", { name: "Code" }).fill("console.log(42)");
  await expect.element(page.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  expect(state.runCode).not.toHaveBeenCalled();
});
