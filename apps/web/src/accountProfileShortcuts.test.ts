import { AccountProfileId, EnvironmentId, MAX_KEYBINDINGS_COUNT } from "@t3tools/contracts";
import { newAccountProfile } from "@t3tools/shared/accountProfiles";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { assert, describe, it } from "vite-plus/test";

import {
  ACCOUNT_PROFILE_SHORTCUT_COMMANDS,
  type AccountProfileShortcutCommand,
  accountProfileShortcutCommandForIndex,
  accountProfileShortcutLabel,
  accountProfileShortcutTarget,
  createAccountProfileShortcutSwitcher,
  isAccountProfileShortcutCommand,
} from "./accountProfileShortcuts";
import {
  resolveShortcutCommand,
  shortcutConflictKey,
  type ShortcutEventLike,
  type ShortcutMatchContext,
} from "./keybindings";

const MAC = "MacIntel";
const WINDOWS = "Win32";
const LINUX = "Linux x86_64";

function profiles(count: number) {
  return Array.from({ length: count }, (_, index) =>
    newAccountProfile(AccountProfileId.make(`p${index + 1}`), `Profile ${index + 1}`, []),
  );
}

function targetId(
  count: number,
  activeIndex: number | null,
  command: AccountProfileShortcutCommand,
): string | undefined {
  const accountProfiles = profiles(count);
  const activeAccountProfileId =
    activeIndex === null ? null : (accountProfiles[activeIndex]?.id ?? null);
  return accountProfileShortcutTarget({ accountProfiles, activeAccountProfileId }, command)?.id;
}

describe("accountProfileShortcutTarget", () => {
  it("does nothing without a second profile", () => {
    for (const command of ACCOUNT_PROFILE_SHORTCUT_COMMANDS) {
      assert.equal(targetId(0, null, command), undefined);
      assert.equal(targetId(1, 0, command), undefined);
    }
  });

  it("toggles between two profiles in either direction", () => {
    assert.equal(targetId(2, 0, "accountProfile.next"), "p2");
    assert.equal(targetId(2, 0, "accountProfile.previous"), "p2");
    assert.equal(targetId(2, 1, "accountProfile.next"), "p1");
    assert.equal(targetId(2, 1, "accountProfile.previous"), "p1");
    assert.equal(targetId(2, 0, "accountProfile.jump.last"), "p2");
    assert.equal(targetId(2, 1, "accountProfile.jump.last"), undefined);
  });

  it("wraps around like browser tabs", () => {
    assert.equal(targetId(4, 1, "accountProfile.next"), "p3");
    assert.equal(targetId(4, 1, "accountProfile.previous"), "p1");
    assert.equal(targetId(4, 3, "accountProfile.next"), "p1");
    assert.equal(targetId(4, 0, "accountProfile.previous"), "p4");
  });

  it("starts at an end when no profile is active", () => {
    assert.equal(targetId(3, null, "accountProfile.next"), "p1");
    assert.equal(targetId(3, null, "accountProfile.previous"), "p3");
  });

  it("picks 1-8 by position and 9 as the last profile", () => {
    assert.equal(targetId(12, 0, "accountProfile.jump.3"), "p3");
    assert.equal(targetId(12, 0, "accountProfile.jump.8"), "p8");
    assert.equal(targetId(12, 0, "accountProfile.jump.last"), "p12");
    // A slot past the end is a no-op, as Cmd+5 is with three tabs.
    assert.equal(targetId(3, 0, "accountProfile.jump.5"), undefined);
    // The active profile's own slot changes nothing.
    assert.equal(targetId(3, 2, "accountProfile.jump.3"), undefined);
  });
});

describe("accountProfileShortcutCommandForIndex", () => {
  it("numbers the first eight and gives the last profile slot 9", () => {
    assert.equal(accountProfileShortcutCommandForIndex(0, 3), "accountProfile.jump.1");
    assert.equal(accountProfileShortcutCommandForIndex(2, 3), "accountProfile.jump.3");
    assert.equal(accountProfileShortcutCommandForIndex(7, 12), "accountProfile.jump.8");
    assert.equal(accountProfileShortcutCommandForIndex(8, 12), null);
    assert.equal(accountProfileShortcutCommandForIndex(11, 12), "accountProfile.jump.last");
    assert.equal(accountProfileShortcutCommandForIndex(8, 9), "accountProfile.jump.last");
    assert.equal(accountProfileShortcutCommandForIndex(3, 3), null);
  });
});

describe("createAccountProfileShortcutSwitcher", () => {
  const environmentId = EnvironmentId.make("env-primary");

  function setup(count: number) {
    const state = {
      accountProfiles: profiles(count),
      activeAccountProfileId: AccountProfileId.make("p1"),
    };
    const calls: string[] = [];
    let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const switcher = createAccountProfileShortcutSwitcher({
      read: () => ({ environmentId, settings: state }),
      select: (_environmentId, profileId) => {
        calls.push(profileId);
        return new Promise<void>((resolve, reject) => {
          settle = {
            resolve: () => {
              state.activeAccountProfileId = profileId;
              resolve();
            },
            reject,
          };
        });
      },
    });
    return { switcher, calls, settle: () => settle };
  }

  it("ignores presses while a switch is saving, then switches again", async () => {
    const { switcher, calls, settle } = setup(3);
    assert.isTrue(switcher.run("accountProfile.next"));
    assert.isTrue(switcher.isPending());
    assert.isFalse(switcher.run("accountProfile.next"));
    assert.isFalse(switcher.run("accountProfile.jump.3"));
    assert.deepEqual(calls, ["p2"]);
    settle()?.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.isFalse(switcher.isPending());
    assert.isTrue(switcher.run("accountProfile.next"));
    assert.deepEqual(calls, ["p2", "p3"]);
  });

  it("frees the next press after a failed switch", async () => {
    const { switcher, calls, settle } = setup(2);
    assert.isTrue(switcher.run("accountProfile.jump.last"));
    settle()?.reject(new Error("offline"));
    await Promise.resolve();
    await Promise.resolve();
    assert.isFalse(switcher.isPending());
    assert.isTrue(switcher.run("accountProfile.jump.2"));
    assert.deepEqual(calls, ["p2", "p2"]);
  });

  it("starts nothing when the shortcut would not change the profile", () => {
    const { switcher, calls } = setup(1);
    assert.isFalse(switcher.run("accountProfile.next"));
    assert.isFalse(switcher.isPending());
    assert.deepEqual(calls, []);
  });
});

function keyEvent(overrides: Partial<ShortcutEventLike>): ShortcutEventLike {
  return { key: "", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...overrides };
}

const ENABLED: Partial<ShortcutMatchContext> = { accountProfileShortcuts: true, isDesktop: true };

function resolve(
  event: ShortcutEventLike,
  platform: string,
  context: Partial<ShortcutMatchContext> = ENABLED,
  keybindings = DEFAULT_RESOLVED_KEYBINDINGS,
) {
  return resolveShortcutCommand(event, keybindings, {
    platform,
    context: { editableFocus: false, ...context },
  });
}

const macDigit = (digit: number) =>
  keyEvent({ key: String(digit), code: `Digit${digit}`, ctrlKey: true });
const otherDigit = (digit: number) =>
  keyEvent({
    key: "!@#$%^&*(".charAt(digit - 1),
    code: `Digit${digit}`,
    altKey: true,
    shiftKey: true,
  });

describe("profile shortcut keybindings", () => {
  it("uses Control on Mac, leaving Command to tabs and thread jumps", () => {
    for (let digit = 1; digit <= 8; digit += 1) {
      assert.equal(resolve(macDigit(digit), MAC), `accountProfile.jump.${digit}`);
    }
    assert.equal(resolve(macDigit(9), MAC), "accountProfile.jump.last");
    assert.equal(
      resolve(keyEvent({ key: "{", code: "BracketLeft", ctrlKey: true, shiftKey: true }), MAC),
      "accountProfile.previous",
    );
    assert.equal(
      resolve(keyEvent({ key: "}", code: "BracketRight", ctrlKey: true, shiftKey: true }), MAC),
      "accountProfile.next",
    );
    assert.equal(
      resolve(keyEvent({ key: "1", code: "Digit1", metaKey: true }), MAC),
      "thread.jump.1",
    );
    assert.equal(
      resolve(keyEvent({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }), MAC),
      "thread.previous",
    );
  });

  it.each([WINDOWS, LINUX])("uses Alt+Shift on %s, leaving Ctrl to tabs", (platform) => {
    for (let digit = 1; digit <= 8; digit += 1) {
      assert.equal(resolve(otherDigit(digit), platform), `accountProfile.jump.${digit}`);
    }
    assert.equal(resolve(otherDigit(9), platform), "accountProfile.jump.last");
    assert.equal(
      resolve(keyEvent({ key: "{", code: "BracketLeft", altKey: true, shiftKey: true }), platform),
      "accountProfile.previous",
    );
    assert.equal(
      resolve(keyEvent({ key: "}", code: "BracketRight", altKey: true, shiftKey: true }), platform),
      "accountProfile.next",
    );
    assert.equal(
      resolve(keyEvent({ key: "1", code: "Digit1", ctrlKey: true }), platform),
      "thread.jump.1",
    );
    // Each platform's profile keys stay out of the other's way.
    assert.equal(resolve(macDigit(1), platform), "thread.jump.1");
    assert.equal(resolve(otherDigit(1), MAC), null);
  });

  it("stays off until the setting turns it on", () => {
    const disabled = { ...ENABLED, accountProfileShortcuts: false };
    assert.equal(resolve(macDigit(1), MAC, disabled), null);
    assert.equal(resolve(otherDigit(1), WINDOWS, disabled), null);
    assert.equal(resolve(macDigit(1), MAC, { isDesktop: true }), null);
  });

  it("leaves the terminal its keys", () => {
    assert.equal(resolve(macDigit(1), MAC, { ...ENABLED, terminalFocus: true }), null);
    assert.equal(resolve(otherDigit(1), LINUX, { ...ENABLED, terminalFocus: true }), null);
  });

  it("works while typing, since these keys type no text", () => {
    assert.equal(
      resolve(macDigit(2), MAC, { ...ENABLED, editableFocus: true, composerFocus: true }),
      "accountProfile.jump.2",
    );
  });

  it("lets a custom binding on the same keys win", () => {
    const custom = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "ctrl+1", command: "chat.new" },
        { key: "alt+shift+2", command: "terminal.toggle" },
      ]),
    );
    assert.equal(resolve(macDigit(1), MAC, ENABLED, custom), "chat.new");
    assert.equal(resolve(otherDigit(2), WINDOWS, ENABLED, custom), "terminal.toggle");
    assert.equal(resolve(macDigit(3), MAC, ENABLED, custom), "accountProfile.jump.3");
  });

  it.each([MAC, WINDOWS, LINUX])("shares no default key with another command on %s", (platform) => {
    // Mac's rules use Control, the others Alt+Shift; each only applies on its own platform.
    const profileRules = DEFAULT_RESOLVED_KEYBINDINGS.filter(
      (rule) =>
        isAccountProfileShortcutCommand(rule.command) &&
        rule.shortcut.ctrlKey === (platform === MAC),
    );
    const profileKeys = new Set(
      profileRules.map((rule) => shortcutConflictKey(rule.shortcut, platform)),
    );
    const clashes = DEFAULT_RESOLVED_KEYBINDINGS.filter(
      (rule) =>
        !isAccountProfileShortcutCommand(rule.command) &&
        profileKeys.has(shortcutConflictKey(rule.shortcut, platform)),
    ).map((rule) => rule.command);
    assert.deepEqual(clashes, []);
    assert.equal(profileRules.length, ACCOUNT_PROFILE_SHORTCUT_COMMANDS.length);
  });

  it("keeps the defaults under the keybinding limit", () => {
    assert.isAtMost(DEFAULT_KEYBINDINGS.length, MAX_KEYBINDINGS_COUNT);
    assert.equal(DEFAULT_RESOLVED_KEYBINDINGS.length, DEFAULT_KEYBINDINGS.length);
  });
});

describe("accountProfileShortcutLabel", () => {
  const label = (command: AccountProfileShortcutCommand, platform: string) =>
    accountProfileShortcutLabel(DEFAULT_RESOLVED_KEYBINDINGS, command, platform);

  it("labels Mac keys with symbols", () => {
    assert.equal(label("accountProfile.jump.1", MAC), "⌃1");
    assert.equal(label("accountProfile.jump.last", MAC), "⌃9");
    assert.equal(label("accountProfile.previous", MAC), "⌃⇧[");
    assert.equal(label("accountProfile.next", MAC), "⌃⇧]");
  });

  it.each([WINDOWS, LINUX])("labels %s keys with words", (platform) => {
    assert.equal(label("accountProfile.jump.1", platform), "Alt+Shift+1");
    assert.equal(label("accountProfile.jump.last", platform), "Alt+Shift+9");
    assert.equal(label("accountProfile.previous", platform), "Alt+Shift+[");
    assert.equal(label("accountProfile.next", platform), "Alt+Shift+]");
  });

  it("follows a custom binding", () => {
    const custom = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "ctrl+alt+n", command: "accountProfile.next" }]),
    );
    assert.equal(accountProfileShortcutLabel(custom, "accountProfile.next", MAC), "⌃⌥N");
  });
});
