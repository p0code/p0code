import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { resolveShortcutCommand } from "../../keybindings";
import { isElementOfAnyWindow } from "../../lib/ownerWindow";
import { isMacPlatform } from "../../lib/utils";

/** Focus starts on the header, and only a key press opens the code's search, so pass it on. */
export function passFindToCode(
  { target, currentTarget, nativeEvent }: ReactKeyboardEvent<HTMLElement>,
  keybindings: ResolvedKeybindingsConfig,
) {
  const viewer = currentTarget.querySelector("diffs-container");
  const code = viewer?.shadowRoot?.querySelector("[data-content]");
  if (!code || !isElementOfAnyWindow(target) || !currentTarget.contains(target)) return;
  if (viewer?.contains(target) || nativeEvent.defaultPrevented) return;
  const context = { previewFocus: true };
  if (resolveShortcutCommand(nativeEvent, keybindings, { context }) !== "preview.find") return;
  // The code answers only its own Find key. The marker keeps app shortcuts on that key from it.
  const mod = isMacPlatform(navigator.platform) ? "metaKey" : "ctrlKey";
  const find = { key: "f", [mod]: true, cancelable: true, composed: true };
  viewer?.setAttribute("data-keybinding-capture", "");
  try {
    if (!code.dispatchEvent(new KeyboardEvent("keydown", find))) nativeEvent.preventDefault();
  } finally {
    viewer?.removeAttribute("data-keybinding-capture");
  }
}
