import "~/index.css";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { BotsSettingsRow } from "./BotsSettingsRow";

const state = vi.hoisted(() => ({
  share: vi.fn(),
  keys: vi.fn(),
  scratch: vi.fn(),
  showEmptyHost: false,
  create: vi.fn(),
  settle: vi.fn(),
  draft: vi.fn(),
  update: vi.fn(),
  files: vi.fn(),
  rename: vi.fn(),
  pin: vi.fn(),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope() {
    const hosts = ["local", "remote", "empty"].map((environmentId) => ({
      environmentId,
      label: environmentId,
      connection: { phase: "connected" },
      serverConfig: {
        scratchWorkspaceRoot: "/scratch",
        environment: { capabilities: { threadAutoSettleOptOut: true, captains: true } },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          accountProfiles: [
            {
              id: "home",
              name: "Personal",
              defaultModelSelection: { instanceId: "hermes", model: "personal-default" },
              instanceOrder: [],
              excludedInstanceIds: [],
              linkedEnvironmentIds: [],
            },
            {
              id: "school",
              name: "School",
              instanceOrder: [],
              excludedInstanceIds: [],
              linkedEnvironmentIds: [],
            },
          ],
          activeAccountProfileId: "school",
          botThreads: { existing: { captain: true, profileId: "school", allowMessages: true } },
        },
      },
    }));
    return {
      scope: { kind: "machine", environmentIds: ["remote"] },
      visibleEnvironments: hosts.filter(
        (host) =>
          host.environmentId === "remote" ||
          (host.environmentId === "empty" && state.showEmptyHost),
      ),
      connectedEnvironments: hosts,
      environments: hosts,
    };
  },
}));
vi.mock("./settingsLayout", () => ({
  useSettingsSearchTarget: () => undefined,
  useSettingsSearchTargetId: () => null,
  SETTINGS_PICKER_TRIGGER_CLASSNAME: "",
  SettingsRow: ({ children, control }: { children: ReactNode; control: ReactNode }) => (
    <div>
      {control}
      {children}
    </div>
  ),
}));
vi.mock("../../state/entities", () => ({
  useProfileThreads: (threads: unknown) => threads,
  useSteadyThreadShells: () =>
    ["local", "remote"].flatMap((environmentId) =>
      ["existing", "legacy"].map((id) => ({
        id,
        environmentId,
        projectId: "project",
        title: id === "existing" ? "Existing" : "🤖 Bot · Legacy",
        modelSelection: { instanceId: "codex", model: "gpt" },
        archivedAt: null,
      })),
    ),
  useProjects: () =>
    ["local", "remote"].map((environmentId) => ({
      id: "project",
      environmentId,
      title: "App",
      archivedAt: null,
      defaultModelSelection: { instanceId: "codex", model: "gpt" },
    })),
  useProfileProjects: (projects: unknown) => projects,
  waitForThreadShell: async () => true,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) => scope === "providers:manage",
  useEnvironmentsWithScope: () => new Set(["local", "remote", "empty"]),
}));
vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ pinThread: state.pin, setThreadAutoSettle: state.settle }),
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    create: state.create,

    updateMetadata: state.rename,
  },
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => command,
}));
vi.mock("../../composerDraftStore", () => ({
  readComposerDraftPrompt: () => "Current notes",
  useComposerDraftStore: { getState: () => ({ setPrompt: state.draft }) },
}));
vi.mock("../../sidebarPendingFileDropStore", () => ({
  useSidebarPendingFileDropStore: { getState: () => ({ queuePendingFileDrop: state.files }) },
}));
vi.mock("../../providerInstances", () => ({
  providerInstanceEntriesFor: () =>
    ["codex", "hermes"].map((instanceId) => ({
      instanceId,
      enabled: true,
      installed: true,
      isAvailable: true,
      snapshot: { auth: { status: "authenticated" } },
      models: [{ slug: "gpt" }],
    })),
}));
vi.mock("../chat/ProviderModelPicker", () => ({
  ProviderModelPicker: ({
    onInstanceModelChange,
  }: {
    onInstanceModelChange: (id: string, model: string) => void;
  }) => (
    <button type="button" onClick={() => onInstanceModelChange("hermes", "example")}>
      Choose Hermes
    </button>
  ),
}));
vi.mock("../../hooks/useSettings", () => ({ useMergedSettings: (settings: unknown) => settings }));
vi.mock("../../modelSelection", () => ({ getCustomModelOptionsByInstance: () => new Map() }));
vi.mock("../../state/projects", () => ({
  primaryAccountProfileSettingsAtom: Atom.make(null),
  projectEnvironment: { openScratch: state.scratch },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: state.update,
    providersValueAtom: Atom.family(() => Atom.make([])),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../chat/guestShareAvailability", () => ({ canShareWithGuestAtom: () => Atom.make(true) }));
vi.mock("../chat/threadKeysDialogState", () => ({ openThreadKeysDialog: state.keys }));
vi.mock("../chat/guestShareDialogState", () => ({ openGuestShareDialog: state.share }));

async function setup(personal = false) {
  state.scratch.mockResolvedValue(AsyncResult.success({ id: "scratch", environmentId: "remote" }));
  vi.clearAllMocks();
  state.pin.mockResolvedValue(AsyncResult.success({}));
  const screen = await render(<BotsSettingsRow />);
  await screen.getByRole("button", { name: "New captain" }).click();
  await screen.getByRole("textbox", { name: "Captain name" }).fill("Scout");
  await screen
    .getByRole("textbox", { name: "Starting instructions" })
    .fill("Review incoming changes.");
  await expect
    .element(screen.getByRole("combobox", { name: "Machine" }))
    .toHaveTextContent("remote");
  const profile = screen.getByRole("combobox", { name: "Profile" });
  await expect.element(profile).toHaveTextContent("School");
  if (personal) {
    await profile.click();
    await page.getByRole("option", { name: "Personal" }).click();
  } else {
    await screen.getByRole("button", { name: "Choose Hermes" }).click();
  }
  await screen.getByRole("button", { name: "Create and open" }).click();
  return screen;
}

it("creates a long-running thread only on the chosen host, with instructions left as a draft", async () => {
  state.create.mockResolvedValue(AsyncResult.success({}));
  state.settle.mockResolvedValue(AsyncResult.success({}));
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await setup();
  expect(state.scratch).toHaveBeenCalledExactlyOnceWith({ environmentId: "remote", input: {} });
  expect(state.create).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: expect.objectContaining({
      title: "Scout",
      projectId: "scratch",
      runtimeMode: "approval-required",
      modelSelection: expect.objectContaining({ instanceId: "hermes", model: "example" }),
    }),
  });
  const threadId: string = state.create.mock.calls[0]![0].input.threadId;
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        botThreads: { [threadId]: { captain: true, profileId: "school", allowMessages: false } },
      },
    },
  });
  expect(state.settle).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "remote", threadId },
    false,
  );
  expect(state.pin).toHaveBeenCalledExactlyOnceWith({ environmentId: "remote", threadId });
  expect(state.draft).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "remote", threadId },
    "Review incoming changes.",
  );
  expect(screen.router?.state.location.href).toContain(threadId);
});
it("offers a machine with no projects and creates with just a name and machine", async ({
  onTestFinished,
}) => {
  vi.clearAllMocks();
  state.showEmptyHost = true;
  onTestFinished(() => {
    state.showEmptyHost = false;
  });
  state.scratch.mockResolvedValue(
    AsyncResult.success({ id: "scratch-empty", environmentId: "empty" }),
  );
  state.create.mockResolvedValue(AsyncResult.success({}));
  state.settle.mockResolvedValue(AsyncResult.success({}));
  state.update.mockResolvedValue(AsyncResult.success({}));
  state.pin.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<BotsSettingsRow />);
  await screen.getByRole("button", { name: "New captain" }).click();
  await screen.getByRole("textbox", { name: "Captain name" }).fill("Daily notes");
  await screen.getByRole("combobox", { name: "Machine" }).click();
  await expect.element(page.getByRole("option", { name: "local" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "empty" }).click();
  expect(state.scratch).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Create and open" }).click();
  expect(state.scratch).toHaveBeenCalledExactlyOnceWith({ environmentId: "empty", input: {} });
  expect(state.create).toHaveBeenCalledExactlyOnceWith({
    environmentId: "empty",
    input: expect.objectContaining({ projectId: "scratch-empty" }),
  });
  expect(state.draft).not.toHaveBeenCalled();
});

it("files a new bot in the chosen profile without switching the workspace profile", async () => {
  state.create.mockResolvedValue(AsyncResult.success({}));
  state.settle.mockResolvedValue(AsyncResult.success({}));
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await setup(true);
  expect(state.create.mock.calls[0]![0].input.modelSelection).toMatchObject({
    instanceId: "hermes",
    model: "personal-default",
  });
  const threadId: string = state.create.mock.calls[0]![0].input.threadId;
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        botThreads: { [threadId]: { captain: true, profileId: "home", allowMessages: false } },
      },
    },
  });
  expect(screen.router?.state.location.href).toContain(threadId);
});

it("keeps the draft and never falls back to a repository if No project fails", async () => {
  state.scratch.mockResolvedValueOnce({ _tag: "Failure" });
  await using screen = await setup();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not start without a project");
  expect(state.create).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("textbox", { name: "Captain name" })).toHaveValue("Scout");
});

it("keeps the form and avoids side effects on a rejected create", async () => {
  state.create.mockResolvedValue({ _tag: "Failure" });
  await using screen = await setup();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(state.draft).not.toHaveBeenCalled();
  expect(state.settle).not.toHaveBeenCalled();
  expect(state.pin).not.toHaveBeenCalled();
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("textbox", { name: "Captain name" })).toHaveValue("Scout");
});

it("navigates to the scoped bot before opening guest sharing", async () => {
  vi.clearAllMocks();
  await using screen = await render(<BotsSettingsRow />);
  await expect.element(screen.getByRole("link", { name: /Existing/ })).toBeVisible();
  await screen.getByRole("button", { name: "Thread keys" }).first().click();
  expect(state.keys).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "remote", threadId: "existing" },
    expect.stringContaining("Existing"),
  );
  expect(state.share).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Share with guest" }).first().click();
  await vi.waitFor(() =>
    expect(state.share).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      threadId: "existing",
    }),
  );
  expect(screen.router?.state.location.pathname).toBe("/remote/existing");
});

it("keeps the captain role and disables messages on profile moves", async () => {
  vi.clearAllMocks();
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<BotsSettingsRow />);
  await screen.getByText("Manage thread").click();
  await screen.getByRole("combobox", { name: "Move to profile" }).click();
  await page.getByRole("option", { name: "Personal" }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        botThreads: { existing: { captain: true, profileId: "home", allowMessages: false } },
      },
    },
  });
});

it("updates only this bot's messaging setting", async () => {
  vi.clearAllMocks();
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<BotsSettingsRow />);
  await screen.getByText("Manage thread").click();
  await screen.getByRole("switch", { name: "Allow messages between assistants" }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        botThreads: { existing: { captain: true, profileId: "school", allowMessages: false } },
      },
    },
  });
});

it("adds dropped text to the existing draft without starting a turn", async () => {
  vi.clearAllMocks();
  await using screen = await render(<BotsSettingsRow />);
  const transfer = new DataTransfer();
  transfer.setData("text/plain", "Follow up");
  screen
    .getByRole("link", { name: /Existing/ })
    .element()
    .dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
  await vi.waitFor(() =>
    expect(state.draft).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "remote", threadId: "existing" },
      "Current notes\nFollow up",
    ),
  );
  expect(screen.router?.state.location.pathname).toBe("/remote/existing");
  expect(state.create).not.toHaveBeenCalled();
});

it("hands files to the destination composer and ignores the file manager text payload", async () => {
  vi.clearAllMocks();
  await using screen = await render(<BotsSettingsRow />);
  const transfer = new DataTransfer();
  const file = new File(["test"], "test.txt");
  transfer.items.add(file);
  transfer.setData("text/plain", "private path");
  screen
    .getByRole("link", { name: /Existing/ })
    .element()
    .dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
  await vi.waitFor(() =>
    expect(state.files).toHaveBeenCalledExactlyOnceWith({
      threadRef: { environmentId: "remote", threadId: "existing" },
      files: [file],
    }),
  );
  expect(state.draft).not.toHaveBeenCalled();
});

it("registers an earlier title-based bot with messages off and preserves its thread", async () => {
  vi.clearAllMocks();
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<BotsSettingsRow />);
  state.pin.mockResolvedValue(AsyncResult.success({}));
  await screen.getByRole("button", { name: "Make captain · Legacy" }).click();
  expect(state.pin).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    threadId: "legacy",
  });
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: {
      patch: {
        botThreads: { legacy: { captain: true, profileId: "school", allowMessages: false } },
      },
    },
  });
  expect(state.create).not.toHaveBeenCalled();
});

it("removes just the registration when a bot has already been renamed", async () => {
  vi.clearAllMocks();
  state.update.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<BotsSettingsRow />);
  await screen.getByText("Manage thread").click();
  await screen.getByRole("button", { name: "Keep as regular thread" }).click();
  expect(state.update).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: { patch: { botThreads: { existing: null } } },
  });
  expect(state.rename).not.toHaveBeenCalled();
  expect(state.pin).not.toHaveBeenCalled();
});

it("keeps the draft and points to registration retry when only settings fail", async () => {
  state.create.mockResolvedValue(AsyncResult.success({}));
  state.settle.mockResolvedValue(AsyncResult.success({}));
  state.update.mockResolvedValue({ _tag: "Failure" });
  await using screen = await setup();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("alert").element().textContent).toContain("Make captain");
  expect(state.create).toHaveBeenCalledTimes(1);
  expect(state.draft).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: "New captain" })).toBeVisible();
});
