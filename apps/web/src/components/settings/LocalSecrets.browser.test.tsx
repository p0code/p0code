import "~/index.css";
import { EnvironmentId, localSecretReference } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SecretsSettingsPanel } from "./SecretsSettings";

const state = vi.hoisted(() => ({
  environment: "laptop",
  canManage: true,
  names: vi.fn(),
  change: vi.fn(),
}));

vi.mock("./SettingsScopeContext", async (original) => ({
  ...(await original()),
  useSettingsScope: () => ({
    scope: { kind: "environment" },
    environment: {
      environmentId: state.environment,
      label: state.environment,
      connection: { phase: "connected" },
      serverConfig: {
        secretProviderSettings: true,
        localSecrets: true,
        credentialStorage: { backend: "file", label: "files" },
      },
    },
  }),
}));
vi.mock("../../state/server", async (original) => ({
  ...(await original()),
  serverEnvironment: {
    configValueAtom: () =>
      Atom.make({
        featureFlags: { secretProviders: true },
        secretReferences: true,
        localSecrets: true,
      }),
    localSecrets: { permissionAtom: () => Atom.make(state.canManage) },
    localSecretNames: state.names,
  },
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original()),
  useEnvironmentSessionState: () => ({
    data: { authenticated: true, permissions: state.canManage ? ["providers:manage"] : [] },
    isPending: false,
    isError: false,
  }),
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
  useEnvironmentSettings: () => ({}),
  useUpdateEnvironmentSettings: () => vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.change }));

it("discards drafts on machine change and redacts private submissions and errors", async () => {
  state.environment = "laptop";
  state.canManage = true;
  state.names.mockReset().mockReturnValue(Atom.make(AsyncResult.success([])));
  state.change.mockReset().mockResolvedValue(AsyncResult.fail(new Error("private-test-value")));
  await using screen = await render(<SecretsSettingsPanel />);
  await expect.element(page.getByText("Secret providers", { exact: true })).toBeVisible();
  const add = page.getByRole("button", { name: "Add secret" });
  await add.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabelText("Key name").fill("API_KEY");
  await dialog.getByLabelText("Secret value").fill("must-never-move");
  state.environment = "other";
  await screen.rerender(<SecretsSettingsPanel />);
  await expect.element(dialog).not.toBeInTheDocument();
  await add.click();
  await expect.element(dialog.getByLabelText("Secret value")).toHaveValue("");
  expect(dialog.element().textContent).toContain("Save only on other");
  await dialog.getByLabelText("Key name").fill("API_KEY");
  await dialog.getByLabelText("Secret value").fill("private-test-value");
  await dialog.getByRole("button", { name: "Save" }).click();
  expect(state.change).toHaveBeenCalledExactlyOnceWith({
    environmentId: "other",
    input: {
      environmentId: "other",
      action: "add",
      name: "API_KEY",
      secret: expect.anything(),
    },
  });
  expect(JSON.stringify(state.change.mock.calls)).not.toContain("private-test-value");
  expect(() => Redacted.value(state.change.mock.calls[0]?.[0].input.secret)).toThrow();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect(dialog.element().textContent).not.toContain("private-test-value");
  await expect.element(dialog.getByLabelText("Secret value")).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  state.canManage = false;
  state.names.mockClear();
  await screen.rerender(<SecretsSettingsPanel />);
  await expect.element(add).not.toBeInTheDocument();
  expect(state.names).not.toHaveBeenCalled();
});

it("only reads names after selecting the local source and stores a reference for that machine", async () => {
  const id = EnvironmentId.make("laptop");
  state.canManage = true;
  state.names.mockReset().mockReturnValue(Atom.make(AsyncResult.success(["API_KEY"])));
  const onChange = vi.fn();
  function Field() {
    const sources = useSecretSources(id);
    return (
      <SecretSourceInput
        sources={sources}
        aria-label="Access token"
        onSecretChange={onChange}
        onCommit={() => {}}
        value=""
      />
    );
  }
  await using screen = await render(<Field />);
  expect(state.names).not.toHaveBeenCalled();
  await screen.getByRole("combobox", { name: "Access token source" }).click();
  await page.getByRole("option", { name: "Local secret" }).click();
  expect(state.names).toHaveBeenCalledWith({ environmentId: id, input: { environmentId: id } });
  await page.getByRole("combobox", { name: "Access token local secret" }).click();
  await page.getByRole("option", { name: "API_KEY" }).click();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(localSecretReference(id, "API_KEY"));
});
