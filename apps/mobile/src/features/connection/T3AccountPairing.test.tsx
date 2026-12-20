import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { T3AccountPairing } from "./T3AccountPairing.android";

type PairResult =
  | { readonly status: "paired"; readonly origin: string; readonly code: string }
  | { readonly status: "approval_pending" }
  | { readonly status: "pairing_code_required" };

const native = vi.hoisted(() => ({
  start: vi.fn(() => "attempt"),
  begin: vi.fn(async () => ({ display: "CODE", link: "https://example.com" })),
  signIn: vi.fn(async () => [{ id: "demo", label: "Demo", origin: "https://demo.example" }]),
  pair: vi.fn(async (): Promise<PairResult> => ({
    status: "paired",
    origin: "https://demo.example",
    code: "one-time",
  })),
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

it("guides to a pairing code or link on relay bearer rejection while keeping machines and session", async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPair = vi.fn(async () => true);
  native.pair
    .mockResolvedValueOnce({ status: "pairing_code_required" })
    .mockResolvedValueOnce({ status: "paired", origin: "https://demo.example", code: "one-time" });
  try {
    act(() => root.render(<T3AccountPairing disabled={false} onPair={onPair} />));
    expect(native.start).not.toHaveBeenCalled();
    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("Demo");
    expect(onPair).not.toHaveBeenCalled();

    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("pairing code or pairing link");
    expect(container.textContent).toContain("Demo");
    expect(container.textContent).toContain("https://demo.example");
    expect(container.textContent).not.toContain("Check that the machine is online");
    expect(onPair).not.toHaveBeenCalled();
    expect(native.cancel).not.toHaveBeenCalled();
    expect(native.start).toHaveBeenCalledTimes(1);

    // The preserved session still pairs successfully when the user tries again.
    await act(async () => container.querySelector("button")?.click());
    expect(native.pair).toHaveBeenCalledTimes(2);
    expect(native.pair).toHaveBeenLastCalledWith("attempt", "demo");
    expect(onPair).toHaveBeenCalledExactlyOnceWith("https://demo.example", "one-time");
    expect(native.cancel).toHaveBeenCalledExactlyOnceWith("attempt");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps machines and session while waiting for computer approval", async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPair = vi.fn(async () => true);
  native.pair.mockResolvedValueOnce({ status: "approval_pending" });
  try {
    act(() => root.render(<T3AccountPairing disabled={false} onPair={onPair} />));
    await act(async () => container.querySelector("button")?.click());
    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("Approve this phone on the computer");
    expect(container.textContent).toContain("Demo");
    expect(onPair).not.toHaveBeenCalled();
    expect(native.cancel).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(native.cancel).toHaveBeenCalledExactlyOnceWith("attempt");
});
