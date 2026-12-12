import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { AgentStorageUsage } from "./AgentStorageUsage";
import { SettingsPageContainer } from "./settingsLayout";

const actions = vi.hoisted(() => ({
  inspect: vi.fn(),
  purge: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: actions.confirm } }),
}));
vi.mock("../../state/server", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    // Other modules (theme, environments) read the real atoms.
    ...(await importOriginal<typeof import("../../state/server")>()),
    serverEnvironment: {
      inspectStorage: actions.inspect,
      purgeAgentStorage: Object.assign(actions.purge, { permissionAtom: () => allowed }),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (fn: unknown) => fn }));

it("previews storage on the selected machine and confirms only its quoted cleanup", async () => {
  const environmentId = EnvironmentId.make("remote");
  actions.inspect.mockResolvedValue({
    _tag: "Success",
    value: {
      sizes: { tools: 125, caches: 100, userdata: 500, worktrees: 250, other: 25 },
      plan: "quote",
      reclaimable: 100,
      busy: false,
    },
  });
  actions.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  actions.purge.mockResolvedValue({ _tag: "Success", value: { bytesFreed: 80, failed: false } });
  await using screen = await render(
    <AgentStorageUsage environmentId={environmentId} label="Remote" />,
  );
  await screen.getByRole("button", { name: "Measure storage" }).click();
  await expect.element(screen.getByText("1000 B in the p0code home folder")).toBeVisible();
  const purge = screen.getByRole("button", { name: "Purge agent cache and dependencies (100 B)" });
  await purge.click();
  expect(actions.purge).not.toHaveBeenCalled();
  await purge.click();
  expect(actions.confirm).toHaveBeenCalledWith(expect.stringContaining("100 B"), {
    variant: "destructive",
  });
  expect(actions.purge).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { plan: "quote" },
  });
  await expect.element(screen.getByRole("status")).toHaveTextContent("Recovered 80 B.");
  expect(actions.inspect).toHaveBeenCalledTimes(2);
});

it("measures at once when a see-what's-using-space link lands on it", async () => {
  actions.inspect.mockClear().mockResolvedValue({
    _tag: "Success",
    value: {
      sizes: { tools: 0, caches: 0, userdata: 0, worktrees: 500, other: 0 },
      plan: "quote",
      reclaimable: 0,
      busy: false,
    },
  });
  await using screen = await render(
    <SettingsPageContainer>
      <AgentStorageUsage environmentId={EnvironmentId.make("remote")} label="Remote" />
    </SettingsPageContainer>,
    { router: "/#storage-remote" },
  );
  await expect.element(screen.getByText("500 B in the p0code home folder")).toBeVisible();
  expect(actions.inspect).toHaveBeenCalledOnce();
});
