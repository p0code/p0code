/**
 * Conservative matching for models a catalog does not list by their exact ID, such as a custom
 * endpoint serving `wandb/deepseek-ai/DeepSeek-V4.1-Flash-1017`.
 */

// A trailing 4-, 6- or 8-digit build or date tag (`-1017`, `-250101`, `-20250101`).
const BUILD_SUFFIX = /-(?:\d{4}|\d{6}|\d{8})$/;
// An explicit `v<major>.<minor>` version, the only form safe to widen to its major.
const MINOR_VERSION = /\bv(\d+)\.\d+(?=$|-)/;

/** Lowercased name without provider or organization prefixes and without a build suffix. */
export function modelFamilyName(model: string): string {
  const key = model.trim().toLowerCase();
  return key.slice(key.lastIndexOf("/") + 1).replace(BUILD_SUFFIX, "");
}

/**
 * Family names to try, nearest first: the model itself, then its major version. Names without a
 * version digit are too generic to match.
 */
export function modelFamilyCandidates(model: string): readonly string[] {
  const family = modelFamilyName(model);
  if (!/\d/.test(family)) return [];
  const major = family.replace(MINOR_VERSION, "v$1");
  return major === family ? [family] : [family, major];
}

/**
 * The window a user set for this model, trying the full ID and then shorter IDs without leading
 * `provider/` segments, so a key copied from the Usage page matches a provider-qualified ID.
 */
export function contextWindowOverride(
  overrides: Readonly<Record<string, number>>,
  model: string,
): number | undefined {
  let key = model.trim();
  while (key.length > 0) {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    const slash = key.indexOf("/");
    if (slash === -1) return undefined;
    key = key.slice(slash + 1);
  }
  return undefined;
}
