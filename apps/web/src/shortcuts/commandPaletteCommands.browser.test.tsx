import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { useThemeEditorStore } from "../components/settings/themeEditorStore";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { accountProfileShortcutSwitcher } from "../state/accountProfiles";
import { installCommandPaletteCommands } from "./commandPaletteCommands";

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+k", command: "commandPalette.toggle" },
  { key: "mod+alt+shift+t", command: "themeEditor.toggle" },
  { key: "mod+u", command: "usage.open" },
]);

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
}

describe("command palette shortcuts", () => {
  it("open the palette while it is mounted, keep it open on repeat, and it closes when it unmounts", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    const repeatEvent = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await screen.rerender(<div />);
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });
});

describe("profile shortcuts", () => {
  function profileKey() {
    // Alt+Shift+2 on Windows and Linux.
    return new KeyboardEvent("keydown", {
      key: "@",
      code: "Digit2",
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
  }

  it.each([false, true])("switch profiles only when turned on (%s)", async (enabled) => {
    setup();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      accountProfileShortcutsEnabled: enabled,
    });
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    using run = vi.spyOn(accountProfileShortcutSwitcher, "run").mockReturnValue(true);
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    const defaults = compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS);
    commands.defer(installCommandPaletteCommands(screen.router!, { keybindings: () => defaults }));

    const event = profileKey();
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(enabled);
    expect(run.mock.calls).toEqual(enabled ? [["accountProfile.jump.2"]] : []);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  });
});
