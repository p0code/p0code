import { expect, it, vi } from "vite-plus/test";
import { desktopComputerUse } from "./ComputerUseBar.ts";

const mocks = vi.hoisted(() => ({
  trusted: vi.fn(() => false),
  setupNeeded: vi.fn(),
  list: vi.fn(),
  execFile: vi.fn(),
  approve: vi.fn(async () => true),
  cursor: vi.fn(),
  show: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("@crowecawcaw/xa11y", () => ({ App: { list: mocks.list } }));
vi.mock("./ComputerActivity.ts", () => ({
  publishComputerSetupNeeded: mocks.setupNeeded,
  offerComputerPreview: () => () => {},
}));
vi.mock("./ComputerApproval.ts", () => ({ confirmComputerAction: mocks.approve }));
vi.mock("./AgentCursor.ts", () => ({ createAgentCursor: mocks.cursor }));
vi.mock("electron", () => ({
  systemPreferences: { isTrustedAccessibilityClient: mocks.trusted },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }) },
  BrowserWindow: class {
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      executeJavaScript: vi.fn(),
    };
    once = vi.fn();
    removeListener = vi.fn();
    loadURL = vi.fn(async () => {});
    show = mocks.show;
    isVisible = () => mocks.show.mock.calls.length > 0;
    isDestroyed = () => false;
    destroy = vi.fn();
  },
}));

it.each([
  { fresh: "false\n", message: "System Settings → Privacy & Security → Accessibility", setup: 1 },
  { fresh: "true\n", message: "quit and reopen p0code", setup: 0 },
  { fresh: new Error("timed out"), message: "If p0code is already on there", setup: 1 },
])("refuses an untrusted Mac app and explains a fresh answer of $fresh", async (row) => {
  mocks.setupNeeded.mockClear();
  mocks.trusted.mockClear();
  mocks.execFile.mockImplementationOnce(
    (_file, _args, _options, done: (error: Error | null, stdout: string) => void) =>
      typeof row.fresh === "string" ? done(null, row.fresh) : done(row.fresh, ""),
  );
  const client = desktopComputerUse("darwin");
  const result = await client.handle(
    {
      type: "computerUseV2",
      provider: "opencode",
      threadId: "t",
      session: "s",
      requestId: "start",
      input: { action: "start", app: "Editor" },
    },
    vi.fn(),
  );
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining(row.message) });
  expect(mocks.trusted.mock.calls).toEqual([[false], [false]]);
  expect(mocks.setupNeeded).toHaveBeenCalledTimes(row.setup);
  expect(mocks.list).not.toHaveBeenCalled();
  expect(mocks.approve).not.toHaveBeenCalled();
});

it("uses process-wide AT-SPI windows only after consent and refuses ambiguous Wayland targets", async () => {
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  const client = desktopComputerUse("linux");
  vi.unstubAllEnvs();
  const start = () =>
    client.handle(
      {
        type: "computerUseV2",
        provider: "codex",
        threadId: "t",
        session: "s",
        requestId: "start",
        input: { action: "start", app: "Editor" },
      },
      vi.fn(),
    );
  const pid = process.pid + 1;
  const windows = vi.fn(async () => [
    {
      pid,
      role: "window",
      name: "Document",
      visible: true,
      enabled: true,
      children: async () => [],
    },
  ]);
  const app = { name: "Editor", pid, windows };
  mocks.list
    .mockResolvedValueOnce([app, { ...app, pid: pid + 1 }])
    .mockResolvedValue([app, { ...app }]);
  expect((await start()).ok).toBe(false);
  expect(mocks.approve).not.toHaveBeenCalled();
  mocks.approve.mockResolvedValueOnce(false);
  expect((await start()).ok).toBe(false);
  expect(windows).not.toHaveBeenCalled();
  try {
    expect(await start()).toMatchObject({ ok: true, message: expect.stringContaining("Document") });
    expect(windows).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledOnce();
    expect(mocks.cursor).not.toHaveBeenCalled();
  } finally {
    client.stop();
  }
});
