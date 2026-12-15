import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { T3AccountPairing } from "./T3AccountPairing.android";

const native = vi.hoisted(() => ({
  start: vi.fn(() => "attempt"),
  begin: vi.fn(async () => ({ display: "CODE", link: "https://example.com" })),
  signIn: vi.fn(async () => [{ id: "demo", label: "Demo", origin: "https://demo.example" }]),
  pair: vi.fn(async () => ({ origin: "https://demo.example", code: "one-time" })),
  cancel: vi.fn(),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native }));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

it("only starts T3 Connect on request and pairs the selected machine with the shared client", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPair = vi.fn(async () => true);
  try {
    act(() => root.render(<T3AccountPairing disabled={false} onPair={onPair} />));
    expect(native.start).not.toHaveBeenCalled();
    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("Demo");
    expect(onPair).not.toHaveBeenCalled();
    await act(async () => {
      const machine = container.querySelector("button");
      machine?.click();
      machine?.click();
    });
    expect(native.pair).toHaveBeenCalledTimes(1);
    expect(native.pair).toHaveBeenCalledWith("attempt", "demo");
    expect(native.cancel).toHaveBeenCalledWith("attempt");
    expect(onPair).toHaveBeenCalledWith("https://demo.example", "one-time");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the signed-in machine list on a failed handoff and cancels on unmount", async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPair = vi.fn(async () => false).mockRejectedValueOnce(new Error("offline"));
  try {
    act(() => root.render(<T3AccountPairing disabled={false} onPair={onPair} />));
    await act(async () => container.querySelector("button")?.click());
    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("Demo");
    expect(native.cancel).not.toHaveBeenCalled();
    await act(async () => container.querySelector("button")?.click());
    expect(onPair).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Demo");
    expect(native.start).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(native.cancel).toHaveBeenCalledExactlyOnceWith("attempt");
});
