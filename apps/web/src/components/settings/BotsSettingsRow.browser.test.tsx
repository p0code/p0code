import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { BotsSettingsRow } from "./BotsSettingsRow";

const state = vi.hoisted(() => ({
  share: vi.fn(),
  create: vi.fn(),
  settle: vi.fn(),
  draft: vi.fn(),
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope() {
    const hosts = ["local", "remote"].map((environmentId) => ({
      environmentId,
      label: environmentId,
      connection: { phase: "connected" },
      serverConfig: {
        environment: { capabilities: { threadAutoSettleOptOut: true } },
        settings: DEFAULT_SERVER_SETTINGS,
      },
    }));
    return {
      scope: { kind: "machine", environmentIds: ["remote"] },
      connectedEnvironments: hosts,
      environments: hosts,
    };
  },
}));
vi.mock("./settingsLayout", () => ({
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
    ["local", "remote"].map((environmentId) => ({
      id: "existing",
      environmentId,
      projectId: "project",
      title: "🤖 Bot · Existing",
      archivedAt: null,
    })),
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
  useEnvironmentsWithScope: () => new Set(["local", "remote"]),
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { create: state.create, setAutoSettle: state.settle },
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => command,
}));
vi.mock("../../composerDraftStore", () => ({
  useComposerDraftStore: { getState: () => ({ setPrompt: state.draft }) },
}));
vi.mock("../../providerInstances", () => ({
  resolveProjectDefaultProviderModelSelection: () => ({ instanceId: "codex", model: "gpt" }),
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => new Map() } }));
vi.mock("../chat/guestShareAvailability", () => ({ canShareWithGuestAtom: () => Atom.make(true) }));
vi.mock("../chat/guestShareDialogState", () => ({ openGuestShareDialog: state.share }));

async function setup() {
  vi.clearAllMocks();
  const screen = await render(<BotsSettingsRow />);
  await screen.getByRole("button", { name: "New bot" }).click();
  await screen.getByRole("textbox", { name: "Bot name" }).fill("Scout");
  await screen
    .getByRole("textbox", { name: "Starting instructions" })
    .fill("Review incoming changes.");
  await screen.getByRole("combobox", { name: "Project and machine" }).click();
  await expect.element(page.getByRole("option", { name: "App · local" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "App · remote" }).click();
  await screen.getByRole("button", { name: "Create and open" }).click();
  return screen;
}

it("creates a long-running thread only on the chosen host, with instructions left as a draft", async () => {
  state.create.mockResolvedValue(AsyncResult.success({}));
  state.settle.mockResolvedValue(AsyncResult.success({}));
  await using screen = await setup();
  expect(state.create).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: expect.objectContaining({
      title: "🤖 Bot · Scout",
      projectId: "project",
      runtimeMode: "approval-required",
    }),
  });
  const threadId: string = state.create.mock.calls[0]![0].input.threadId;
  expect(state.settle).toHaveBeenCalledExactlyOnceWith({
    environmentId: "remote",
    input: { threadId, enabled: false },
  });
  expect(state.draft).toHaveBeenCalledExactlyOnceWith(
    { environmentId: "remote", threadId },
    "Review incoming changes.",
  );
  expect(screen.router?.state.location.href).toContain(threadId);
});
it("keeps the form and avoids side effects on a rejected create", async () => {
  state.create.mockResolvedValue({ _tag: "Failure" });
  await using screen = await setup();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(state.draft).not.toHaveBeenCalled();
  expect(state.settle).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("textbox", { name: "Bot name" })).toHaveValue("Scout");
});

it("navigates to the scoped bot before opening guest sharing", async () => {
  vi.clearAllMocks();
  await using screen = await render(<BotsSettingsRow />);
  await expect.element(screen.getByRole("link", { name: /Existing/ })).toBeVisible();
  expect(state.share).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Share with guest" }).click();
  await vi.waitFor(() =>
    expect(state.share).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      threadId: "existing",
    }),
  );
  expect(screen.router?.state.location.pathname).toBe("/remote/existing");
});
