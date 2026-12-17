import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { LocalAgentPairing } from "./LocalAgentPairing.android";
import {
  IDENTITY_SCRIPT,
  LOCAL_ORIGIN,
  PAIR_SCRIPT,
  START_SCRIPT,
  STATUS_SCRIPT,
} from "./termuxScripts";

const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0, error: null });
const native = vi.hoisted(() => ({
  isTermuxInstalled: vi.fn(() => true),
  hasPermission: vi.fn(() => true),
  requestPermission: vi.fn(async () => ({ granted: true })),
  openTermux: vi.fn(() => true),
  launch: vi.fn(),
  run: vi.fn(),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

it("runs nothing until asked, then starts the Termux server and pairs over loopback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ environmentId: "local" })),
  );
  native.run.mockImplementation(async (script: string) => {
    if (script === STATUS_SCRIPT) return { ...ok(), exitCode: 1 };
    if (script === IDENTITY_SCRIPT) return ok("local");
    if (script === PAIR_SCRIPT) return ok('{"credential":"one-time"}');
    return ok("installed");
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPair = vi.fn(async () => true);
  const press = (label: string) =>
    act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === label)?.click(),
    );
  try {
    act(() => root.render(<LocalAgentPairing disabled={false} onPair={onPair} />));
    expect(native.run).not.toHaveBeenCalled();
    await press("Set up");
    expect(native.run).not.toHaveBeenCalled();
    await press("Start and connect");
    expect(native.launch).toHaveBeenCalledWith(START_SCRIPT, "p0code server");
    expect(onPair).toHaveBeenCalledWith(LOCAL_ORIGIN, "one-time");
    native.run.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ environmentId: "other" })),
    );
    await press("Connect");
    expect(container.textContent).toContain("does not match");
    expect(native.run.mock.calls.some(([script]) => script === PAIR_SCRIPT)).toBe(false);
    expect(onPair).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
