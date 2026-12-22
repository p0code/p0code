import { useSyncExternalStore } from "react";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

// `useKeyboardState` only flips on willShow and didHide. This follows the will-events, so a
// layout that makes room for the keyboard gives it back as soon as the keyboard starts hiding.
// Android also repairs a nonanimated inset change with a did-event and no will-event.
let keyboardShowing = KeyboardController.isVisible();
function subscribeKeyboardShowing(onChange: () => void) {
  keyboardShowing = KeyboardController.isVisible();
  const follow = (name: Parameters<typeof KeyboardEvents.addListener>[0], showing: boolean) =>
    KeyboardEvents.addListener(name, () => {
      keyboardShowing = showing;
      onChange();
    });
  const subscriptions = [
    follow("keyboardWillShow", true),
    follow("keyboardDidShow", true),
    follow("keyboardWillHide", false),
    follow("keyboardDidHide", false),
  ];
  return () => {
    for (const subscription of subscriptions) subscription.remove();
  };
}
const getKeyboardShowing = () => keyboardShowing;

export function useSoftKeyboardShowing() {
  return useSyncExternalStore(subscribeKeyboardShowing, getKeyboardShowing);
}
