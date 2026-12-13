import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "./path.ts";

/**
 * macOS asks before a process reads another app's data (kTCCServiceSystemPolicyAppData).
 * The protection covers most of `~/Library` (containers, Mail, Messages, Safari, caches) and
 * `~/.Trash`, so a walk that starts at the home folder or above it must not descend into them.
 * A root the user picked inside these folders still walks normally.
 */
const PROTECTED_HOME_DIRECTORIES = ["Library", ".Trash"] as const;

const trimTrailingSeparators = (value: string) => value.replace(/[\\/]+$/, "");

// macOS volumes are usually case-insensitive, and Windows paths compare case-insensitively.
const pathKey = (value: string) => normalizeProjectPathForComparison(value).toLowerCase();

const isSameOrInside = (root: string, candidate: string) =>
  isSameOrInsideProjectPath(pathKey(root), pathKey(candidate));

const protectedHomeDirectories = (homeDirectory: string) => {
  const home = trimTrailingSeparators(homeDirectory);
  return PROTECTED_HOME_DIRECTORIES.map((name) => `${home}/${name}`);
};

/** Whether `candidate` is inside a location macOS protects as another app's data. */
export const isMacosAppDataPath = (
  candidate: string,
  homeDirectory: string,
  platform: NodeJS.Platform,
): boolean =>
  platform === "darwin" &&
  protectedHomeDirectories(homeDirectory).some((directory) => isSameOrInside(directory, candidate));

/**
 * Whether a walk from `root` starts at the home folder or above it, so it would reach the
 * protected locations without an explicit choice of them.
 */
export const walkerCrossesMacosAppData = (
  root: string,
  homeDirectory: string,
  platform: NodeJS.Platform,
): boolean => platform === "darwin" && isSameOrInside(root, homeDirectory);

/** Whether a walk rooted at `root` must not descend into `directory`. */
export const shouldSkipMacosAppDataDirectory = (input: {
  readonly directory: string;
  readonly root: string;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
}): boolean =>
  walkerCrossesMacosAppData(input.root, input.homeDirectory, input.platform) &&
  isMacosAppDataPath(input.directory, input.homeDirectory, input.platform);
