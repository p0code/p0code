import { act, useLayoutEffect, type HTMLAttributes } from "react";
import { createRoot } from "react-dom/client";
import type { KeyboardEventData } from "react-native-keyboard-controller";
import { expect, it, vi } from "vite-plus/test";

const listeners = vi.hoisted(() => new Map<string, Set<(event: KeyboardEventData) => void>>());
const native = vi.hoisted(() => ({
  dismiss: vi.fn(),
  os: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
}));

// Exercises the patched library source with only its native bindings replaced.
vi.mock("react-native-keyboard-controller/src/bindings", () => ({
  KeyboardEvents: {
    addListener: (name: string, listener: (event: KeyboardEventData) => void) => {
      const named = listeners.get(name) ?? new Set();
      named.add(listener);
      listeners.set(name, named);
      return { remove: () => named.delete(listener) };
    },
  },
  KeyboardControllerNative: { dismiss: native.dismiss },
}));
// The package root also loads native views; the hooks under test need only these two.
vi.mock("react-native-keyboard-controller", async () => ({
  ...(await import("react-native-keyboard-controller/src/bindings")),
  ...(await import("react-native-keyboard-controller/src/module")),
}));
// React Native's own dismiss reaches only inputs it registered, never the native composer editor.
vi.mock("react-native", () => ({
  Keyboard: { dismiss: () => {} },
  Platform: { OS: native.os },
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  View: ({
    children,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
  }: HTMLAttributes<HTMLDivElement>) => (
    <div {...{ onTouchStart, onTouchMove, onTouchEnd, onTouchCancel }}>{children}</div>
  ),
}));

import { useKeyboardState } from "react-native-keyboard-controller/src/hooks/useKeyboardState";
import { KeyboardController } from "react-native-keyboard-controller/src/module";

import { WorkspaceTabPanes } from "../layout/workspace/WorkspaceTabPanes";
import { dismissKeyboard } from "./dismissKeyboard";
import { useModalDismissal } from "./useModalDismissal";
import { useSoftKeyboardShowing } from "./useSoftKeyboardShowing";

function emit(name: string, height: number) {
  const event: KeyboardEventData = {
    height,
    duration: 0,
    timestamp: 1,
    target: 42,
    type: "default",
    appearance: "light",
  };
  act(() => {
    for (const listener of listeners.get(name) ?? []) listener(event);
  });
}

function KeyboardState() {
  const { isVisible, height } = useKeyboardState();
  return <output>{JSON.stringify({ isVisible, height })}</output>;
}

// The library keeps keyboard state at module scope; every test starts and ends hidden.
function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  emit("keyboardDidHide", 0);
  return { [Symbol.dispose]: () => emit("keyboardDidHide", 0) };
}

function renderKeyboardState() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<KeyboardState />));
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

// Android's syncKeyboardPosition repairs a nonanimated IME inset change with
// keyboardDidHide then keyboardDidShow, and no keyboardWillShow.
it("reports the keyboard shown after Android repairs the IME inset without keyboardWillShow", () => {
  using _keyboard = setup();
  using screen = renderKeyboardState();

  emit("keyboardDidShow", 376);

  expect({
    isVisible: KeyboardController.isVisible(),
    height: KeyboardController.state().height,
    hook: JSON.parse(screen.container.textContent ?? ""),
  }).toEqual({ isVisible: true, height: 376, hook: { isVisible: true, height: 376 } });
});

function SoftKeyboardShowing() {
  return <output>{String(useSoftKeyboardShowing())}</output>;
}

it("follows Android's inset repair, which sends no will-event, in both directions", () => {
  using _keyboard = setup();
  const container = document.createElement("div");
  const root = createRoot(container);
  using _screen = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<SoftKeyboardShowing />));

  emit("keyboardDidShow", 376);
  expect(container.textContent).toBe("true");

  emit("keyboardDidHide", 0);
  expect(container.textContent).toBe("false");
});

// The release transform inlines Platform.OS, so each platform needs its own run.
const android = native.os === "android";

it("dismisses the native composer's keyboard through the controller on Android only", () => {
  using _keyboard = setup();
  native.dismiss.mockClear();
  emit("keyboardDidShow", 376);

  dismissKeyboard();

  expect(native.dismiss).toHaveBeenCalledTimes(android ? 1 : 0);
});

it("runs a modal pick at once on Android and after dismissal on iOS, only once", () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const onClose = vi.fn();
  const run = vi.fn();
  let modal: ReturnType<typeof useModalDismissal> | undefined;
  function Probe() {
    const current = useModalDismissal(onClose);
    useLayoutEffect(() => {
      modal = current;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  using _screen = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<Probe />));

  act(() => modal?.close(run));
  expect(run).toHaveBeenCalledTimes(android ? 1 : 0);

  // A late native onDismiss or the iOS fallback never runs it twice.
  act(() => {
    modal?.onDismiss();
    vi.runAllTimers();
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it.runIf(android)(
  "restores workspace controls on a vertical drag without a scroll or keyboard hide event",
  () => {
    using _keyboard = setup();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _screen = { [Symbol.dispose]: () => act(() => root.unmount()) };
    const render = (extra: boolean) =>
      act(() =>
        root.render(
          <>
            <WorkspaceTabPanes
              tabs={["threads"]}
              selected="threads"
              renderTab={() => <SoftKeyboardShowing />}
            />
            {extra && <SoftKeyboardShowing />}
          </>,
        ),
      );
    render(false);
    const visible = () =>
      Array.from(container.querySelectorAll("output"), (node) => node.textContent === "true");
    const touch = (type: string, pageX: number, pageY: number) =>
      act(() => {
        container.firstElementChild!.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), { pageX, pageY, touches: [{}] }),
        );
      });
    emit("keyboardDidShow", 376);
    touch("touchstart", 10, 100);
    touch("touchend", 10, 101);
    touch("touchstart", 10, 100);
    touch("touchmove", 60, 105);
    touch("touchend", 60, 185);
    expect(visible()).toEqual([true]);
    touch("touchstart", 10, 100);
    touch("touchmove", 12, 145);
    expect(visible()).toEqual([false]);
    // A pane mounting while the controller still reports visible must not hide the tabs again.
    render(true);
    expect(visible()).toEqual([false, false]);
    emit("keyboardDidShow", 376);
    expect(visible()).toEqual([true, true]);
    touch("touchstart", 10, 100);
    touch("touchcancel", 11, 80);
    expect(visible()).toEqual([false, false]);
  },
);
