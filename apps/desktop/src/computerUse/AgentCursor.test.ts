import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => {
  const contents = {
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    executeJavaScript: vi.fn(async (_script: string) => undefined),
  };
  const window = {
    webContents: contents,
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    loadURL: vi.fn(async (_url: string) => {}),
    setBounds: vi.fn(),
    isVisible: vi.fn(() => false),
    showInactive: vi.fn(),
    isDestroyed: vi.fn(() => false),
    destroy: vi.fn(),
  };
  const displays = [
    { bounds: { x: 0, y: 0, width: 1440, height: 900 } },
    { bounds: { x: 1440, y: 0, width: 1920, height: 1080 } },
  ];
  const screen = {
    screenToDipRect: (_window: null, rect: object) => rect,
    getDisplayNearestPoint: vi.fn(
      (point: { x: number; y: number }) => displays[point.x >= 1440 ? 1 : 0],
    ),
  };
  return {
    window,
    contents,
    screen,
    BrowserWindow: vi.fn(function BrowserWindow(_options: Record<string, unknown>) {
      return window;
    }),
  };
});
vi.mock("electron", () => ({ BrowserWindow: electron.BrowserWindow, screen: electron.screen }));

import { createAgentCursor, cursorPoint } from "./AgentCursor.ts";

const display = { x: 0, y: 0, width: 1440, height: 900 };

describe("cursorPoint", () => {
  it("rests on the control centre", () => {
    expect(cursorPoint({ x: 100, y: 200, width: 81, height: 20 }, display)).toEqual({
      x: 141,
      y: 210,
    });
  });
  it("stays inside the display for controls at or past its edge", () => {
    expect(cursorPoint({ x: -50, y: 890, width: 40, height: 40 }, display)).toEqual({
      x: 6,
      y: 894,
    });
  });
  it("ignores missing, empty or invalid bounds", () => {
    expect(cursorPoint(null, display)).toBeUndefined();
    expect(cursorPoint({ x: 1, y: 1, width: 0, height: 5 }, display)).toBeUndefined();
    expect(cursorPoint({ x: Number.NaN, y: 1, width: 5, height: 5 }, display)).toBeUndefined();
  });
});

describe("createAgentCursor", () => {
  it("converts Windows physical coordinates before choosing a display", async () => {
    const convert = vi
      .spyOn(electron.screen, "screenToDipRect")
      .mockReturnValue({ x: 750, y: 50, width: 50, height: 20 });
    try {
      const cursor = createAgentCursor("codex", true);
      await cursor.point({ x: 1500, y: 100, width: 100, height: 40 }, "Press");
      expect(electron.screen.getDisplayNearestPoint).toHaveBeenCalledWith({ x: 775, y: 60 });
      cursor.close();
    } finally {
      convert.mockRestore();
    }
  });
  beforeEach(() => {
    vi.clearAllMocks();
    electron.window.isVisible.mockReturnValue(false);
    electron.window.isDestroyed.mockReturnValue(false);
  });
  it("is a non-focusable click-through overlay", () => {
    createAgentCursor("codex");
    const options = electron.BrowserWindow.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      focusable: false,
      transparent: true,
      show: false,
      frame: false,
      skipTaskbar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    expect(electron.window.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    expect(electron.window.showInactive).not.toHaveBeenCalled();
  });
  it("animates to the control on its display without taking focus", async () => {
    const cursor = createAgentCursor("codex");
    await cursor.point({ x: 1500, y: 100, width: 100, height: 40 }, "Press");
    expect(electron.window.setBounds).toHaveBeenCalledWith({
      x: 1440,
      y: 0,
      width: 1920,
      height: 1080,
    });
    expect(electron.window.showInactive).toHaveBeenCalledOnce();
    const scripts = electron.contents.executeJavaScript.mock.calls.map(([script]) => script);
    expect(scripts).toContain('agentCursor.move(110, 120, "codex · Press")');
    electron.window.isVisible.mockReturnValue(true);
    await cursor.point({ x: 1600, y: 100, width: 100, height: 40 }, "Fill");
    await cursor.click();
    expect(electron.window.setBounds).toHaveBeenCalledOnce();
    expect(electron.window.showInactive).toHaveBeenCalledOnce();
    expect(electron.contents.executeJavaScript).toHaveBeenLastCalledWith("agentCursor.click()");
  });
  it("does nothing without bounds and after close", async () => {
    const cursor = createAgentCursor("codex");
    await cursor.point(null, "Press");
    await cursor.click();
    cursor.close();
    expect(electron.window.destroy).toHaveBeenCalledOnce();
    electron.window.isDestroyed.mockReturnValue(true);
    await cursor.point({ x: 1, y: 1, width: 10, height: 10 }, "Press");
    cursor.close();
    expect(electron.window.destroy).toHaveBeenCalledOnce();
    expect(electron.window.showInactive).not.toHaveBeenCalled();
  });
});
