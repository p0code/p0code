import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { dismissKeyboard } from "./dismissKeyboard";

// Tabs and compose must agree even if another retained pane mounts mid-dismissal.
const listeners = new Set<() => void>();
let keyboardShowing = KeyboardController.isVisible();
function setKeyboardShowing(showing: boolean) {
  if (keyboardShowing === showing) return;
  keyboardShowing = showing;
  for (const listener of listeners) listener();
}

function followKeyboard() {
  keyboardShowing = KeyboardController.isVisible();
  // Follow the start of the animation, plus Android's nonanimated inset repairs.
  return [
    KeyboardEvents.addListener("keyboardWillShow", () => setKeyboardShowing(true)),
    KeyboardEvents.addListener("keyboardDidShow", () => setKeyboardShowing(true)),
    KeyboardEvents.addListener("keyboardWillHide", () => setKeyboardShowing(false)),
    KeyboardEvents.addListener("keyboardDidHide", () => setKeyboardShowing(false)),
  ];
}

let subscriptions: ReturnType<typeof followKeyboard> = [];
function subscribeKeyboardShowing(onChange: () => void) {
  if (listeners.size === 0) subscriptions = followKeyboard();
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      for (const subscription of subscriptions) subscription.remove();
      subscriptions = [];
    }
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}

export function dismissWorkspaceKeyboardOnDrag() {
  if (!keyboardShowing) return;
  // Android can miss a hide event. Dismissing an already closed IME won't send another.
  setKeyboardShowing(false);
  dismissKeyboard();
}
