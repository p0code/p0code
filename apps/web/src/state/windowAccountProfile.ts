import { AccountProfileId, EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { withAccountProfile } from "@t3tools/shared/accountProfiles";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

const storageKey = "p0code.windowAccountProfile";
const Selection = Schema.Struct({ primaryId: EnvironmentId, profileId: AccountProfileId });

const decodeSelection = Schema.decodeUnknownSync(Schema.fromJsonString(Selection));

function restoreSelection() {
  try {
    const value = window.sessionStorage.getItem(storageKey);
    return value === null ? null : decodeSelection(value);
  } catch {
    return null;
  }
}

// sessionStorage survives a reload, but each tab or Electron window has its own copy.
export const windowAccountProfileAtom = Atom.make<typeof Selection.Type | null>(
  restoreSelection(),
).pipe(Atom.keepAlive);

export function rememberWindowProfile(
  registry: AtomRegistry.AtomRegistry,
  primaryId: EnvironmentId,
  profileId: AccountProfileId | null,
) {
  const current = registry.get(windowAccountProfileAtom);
  if (current?.primaryId === primaryId && current.profileId === profileId) return;
  if (current === null && profileId === null) return;
  const selection = profileId === null ? null : { primaryId, profileId };
  registry.set(windowAccountProfileAtom, selection);
  try {
    if (selection === null) window.sessionStorage.removeItem(storageKey);
    else window.sessionStorage.setItem(storageKey, JSON.stringify(selection));
  } catch {
    // Keep the in-memory choice even when the browser blocks storage.
  }
}

// Host pressure and provider events often reuse the settings object. Preserve its view too.
const views = new WeakMap<ServerSettings, ServerSettings>();

export function windowProfileSettings(
  settings: ServerSettings,
  primaryId: EnvironmentId | null,
  selection: typeof Selection.Type | null,
): ServerSettings {
  if (!selection || selection.primaryId !== primaryId) return settings;
  const previous = views.get(settings);
  if (previous?.activeAccountProfileId === selection.profileId) return previous;
  const view = withAccountProfile(settings, selection.profileId);
  if (view !== settings) views.set(settings, view);
  return view;
}
