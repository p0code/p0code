import {
  ACCOUNT_PROFILE_JUMP_KEYBINDING_COMMANDS,
  type AccountProfile,
  type AccountProfileId,
  type AccountProfileJumpKeybindingCommand,
  type EnvironmentId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

import { shortcutLabelForCommand } from "./keybindings";

export type AccountProfileShortcutCommand =
  | "accountProfile.previous"
  | "accountProfile.next"
  | AccountProfileJumpKeybindingCommand;

export const ACCOUNT_PROFILE_SHORTCUT_COMMANDS: ReadonlyArray<AccountProfileShortcutCommand> = [
  "accountProfile.previous",
  "accountProfile.next",
  ...ACCOUNT_PROFILE_JUMP_KEYBINDING_COMMANDS,
];

export function isAccountProfileShortcutCommand(
  command: KeybindingCommand,
): command is AccountProfileShortcutCommand {
  return (ACCOUNT_PROFILE_SHORTCUT_COMMANDS as ReadonlyArray<KeybindingCommand>).includes(command);
}

interface ProfileSettings {
  readonly accountProfiles: ReadonlyArray<AccountProfile>;
  readonly activeAccountProfileId: AccountProfileId | null;
}

/**
 * The profile a shortcut picks, browser-tab style: previous/next wrap around, 1-8 pick by position,
 * "last" picks the final profile. Undefined when it would change nothing (one profile, a slot past
 * the end, or the profile already active).
 */
export function accountProfileShortcutTarget(
  settings: ProfileSettings,
  command: AccountProfileShortcutCommand,
): AccountProfile | undefined {
  const profiles = settings.accountProfiles;
  const count = profiles.length;
  const current = profiles.findIndex((profile) => profile.id === settings.activeAccountProfileId);
  let target: AccountProfile | undefined;
  if (command === "accountProfile.previous" || command === "accountProfile.next") {
    const step = command === "accountProfile.next" ? 1 : -1;
    // No active profile yet: next starts at the first, previous at the last.
    const index = current < 0 ? (step > 0 ? 0 : count - 1) : (current + step + count) % count;
    target = profiles[index];
  } else if (command === "accountProfile.jump.last") {
    target = profiles[count - 1];
  } else {
    target = profiles[ACCOUNT_PROFILE_JUMP_KEYBINDING_COMMANDS.indexOf(command)];
  }
  return target === undefined || target.id === settings.activeAccountProfileId ? undefined : target;
}

/** The numbered shortcut for the profile at `index`: slots 1-8, then "last" for the final one. */
export function accountProfileShortcutCommandForIndex(
  index: number,
  count: number,
): AccountProfileJumpKeybindingCommand | null {
  if (index < 0 || index >= count) return null;
  if (index < 8) return ACCOUNT_PROFILE_JUMP_KEYBINDING_COMMANDS[index] ?? null;
  return index === count - 1 ? "accountProfile.jump.last" : null;
}

/**
 * The key label for a profile shortcut on this platform (⌃1 on Mac, Alt+Shift+1 elsewhere),
 * following custom bindings. Shown whether or not the shortcuts are turned on.
 */
export function accountProfileShortcutLabel(
  keybindings: ResolvedKeybindingsConfig,
  command: AccountProfileShortcutCommand,
  platform?: string,
): string | null {
  return shortcutLabelForCommand(keybindings, command, {
    ...(platform === undefined ? {} : { platform }),
    context: { accountProfileShortcuts: true },
  });
}

/**
 * Runs shortcut switches one at a time: presses while a switch is still saving are ignored, the
 * same as the sidebar profile menu, so a burst of keys cannot land out of order.
 */
export function createAccountProfileShortcutSwitcher(options: {
  readonly read: () => {
    readonly environmentId: EnvironmentId;
    readonly settings: ProfileSettings;
  } | null;
  readonly select: (environmentId: EnvironmentId, profileId: AccountProfileId) => Promise<void>;
}) {
  let pending = false;
  return {
    isPending: () => pending,
    /** Returns whether a switch started. */
    run(command: AccountProfileShortcutCommand): boolean {
      if (pending) return false;
      const current = options.read();
      const target = current && accountProfileShortcutTarget(current.settings, command);
      if (!current || !target) return false;
      pending = true;
      // The select reports its own failures; either way the next press may switch again.
      const release = () => {
        pending = false;
      };
      void options.select(current.environmentId, target.id).then(release, release);
      return true;
    },
  };
}
