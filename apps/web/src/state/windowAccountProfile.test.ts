import { AccountProfileId, DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { newAccountProfile } from "@t3tools/shared/accountProfiles";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  rememberWindowProfile,
  windowAccountProfileAtom,
  windowProfileSettings,
} from "./windowAccountProfile";

const primary = EnvironmentId.make("home");
const personal = AccountProfileId.make("personal");
const work = AccountProfileId.make("work");
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  accountProfiles: [
    newAccountProfile(personal, "Personal", []),
    newAccountProfile(work, "Work", []),
  ],
  activeAccountProfileId: personal,
};

describe("window account profile", () => {
  it("keeps simultaneous windows independent through incoming settings changes", () => {
    const first = AtomRegistry.make();
    const second = AtomRegistry.make();
    rememberWindowProfile(first, primary, personal);
    rememberWindowProfile(second, primary, personal);
    rememberWindowProfile(first, primary, work);
    expect(
      windowProfileSettings(settings, primary, first.get(windowAccountProfileAtom))
        .activeAccountProfileId,
    ).toBe(work);
    expect(windowProfileSettings(settings, primary, second.get(windowAccountProfileAtom))).toBe(
      settings,
    );
    const incoming = { ...settings, activeAccountProfileId: work };
    expect(
      windowProfileSettings(incoming, primary, second.get(windowAccountProfileAtom))
        .activeAccountProfileId,
    ).toBe(personal);
    expect(settings.activeAccountProfileId).toBe(personal);
  });

  it("restores this tab on reload without persisting a deleted choice", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    try {
      rememberWindowProfile(AtomRegistry.make(), primary, work);
      vi.resetModules();
      const reloaded = await import("./windowAccountProfile");
      const registry = AtomRegistry.make();
      expect(registry.get(reloaded.windowAccountProfileAtom)).toEqual({
        primaryId: primary,
        profileId: work,
      });
      reloaded.rememberWindowProfile(registry, primary, null);
      expect(storage.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores a deleted profile and a selection from another primary", () => {
    const selected = { primaryId: primary, profileId: work };
    const removed = { ...settings, accountProfiles: settings.accountProfiles.slice(0, 1) };
    expect(windowProfileSettings(removed, primary, selected)).toBe(removed);
    expect(windowProfileSettings(settings, primary, selected)).toBe(
      windowProfileSettings(settings, primary, selected),
    );
    expect(windowProfileSettings(settings, EnvironmentId.make("other"), selected)).toBe(settings);
  });
});
