import { useEffect, useEffectEvent, useRef } from "react";
import { isMacPlatform } from "../../lib/utils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";

export function useUsageFind(onFind?: () => void) {
  const searchRef = useRef<HTMLInputElement>(null);
  const onFindKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const mod = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    if (!mod || event.shiftKey || event.altKey || event.key.toLowerCase() !== "f") return;
    if (
      (!onFind && !searchRef.current) ||
      event.defaultPrevented ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;
    // Capture phase, so the chat's own find does not open behind the Usage page.
    event.preventDefault();
    event.stopPropagation();
    onFind?.();
    // The model view can mount its search field in response to this shortcut.
    requestAnimationFrame(() => searchRef.current?.select());
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener for find
  useEffect(() => {
    window.addEventListener("keydown", onFindKeyDown, true);
    return () => window.removeEventListener("keydown", onFindKeyDown, true);
  }, []);
  return searchRef;
}
