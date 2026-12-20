/**
 * Finds the provider apps a local project most likely already deploys to, so a person can link one
 * instead of creating a duplicate. Only reads the project's files; it never deploys or creates.
 */
import type { DeployDiscoveryMatch, DeployProviderProject } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** What the local project says about itself. */
export interface LocalProjectHints {
  /** `projectId` from `.vercel/project.json`, written by `vercel link`. */
  readonly vercelProjectId: string | null;
  /** `owner/repo` of the `origin` remote, lowercased. */
  readonly repository: string | null;
  /** Normalized names the project goes by: its folder and its package.json name. */
  readonly names: ReadonlyArray<string>;
}

const MATCH_RANK: Record<DeployDiscoveryMatch, number> = {
  "vercel-link": 0,
  repository: 1,
  name: 2,
};

/** Lowercase, with runs of anything but letters and digits turned into single dashes. */
export const normalizeName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** `owner/repo` from an https, ssh or scp-style Git URL; null when it has no such path. */
export const repositorySlug = (url: string): string | null => {
  const path = url
    .trim()
    .replace(/^[a-z+]+:\/\/[^/]+\//i, "")
    .replace(/^[^@/]+@[^:/]+:/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = path.split("/").filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  return parts.slice(-2).join("/").toLowerCase();
};

/** The `origin` URL in a Git config file's text. */
export const originUrl = (config: string): string | null => {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/.test(section[1]!.trim());
      continue;
    }
    const url = inOrigin ? /^\s*url\s*=\s*(.+?)\s*$/.exec(line) : null;
    if (url) return url[1]!;
  }
  return null;
};

/** How a provider app matches the local project, or null when nothing points at it. */
export const matchProject = (
  project: DeployProviderProject,
  hints: LocalProjectHints,
): DeployDiscoveryMatch | null => {
  if (project.createsNew === true) return null;
  if (hints.vercelProjectId !== null && project.id === hints.vercelProjectId) return "vercel-link";
  if (hints.repository !== null && project.repository?.toLowerCase() === hints.repository)
    return "repository";
  const name = normalizeName(project.appName ?? project.name);
  if (name.length > 0 && hints.names.includes(name)) return "name";
  return null;
};

export const compareMatches = (left: DeployDiscoveryMatch, right: DeployDiscoveryMatch): number =>
  MATCH_RANK[left] - MATCH_RANK[right];

/** Reads the hints from the project's folder; anything missing or unreadable is left out. */
export const readLocalProjectHints = Effect.fn("deploy.readLocalProjectHints")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const readJsonField = (text: string | null, field: string): string | null => {
    if (text === null) return null;
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value !== "object" || value === null) return null;
      const entry = (value as Record<string, unknown>)[field];
      return typeof entry === "string" && entry.trim().length > 0 ? entry.trim() : null;
    } catch {
      return null;
    }
  };

  // A worktree's `.git` is a file naming its git dir, whose `commondir` holds the shared config.
  const gitConfig = Effect.gen(function* () {
    const dotGit = path.join(root, ".git");
    const pointer = yield* readText(dotGit);
    if (pointer === null) return yield* readText(path.join(dotGit, "config"));
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
    if (gitDir === undefined) return null;
    const resolved = path.resolve(root, gitDir);
    const common = (yield* readText(path.join(resolved, "commondir")))?.trim();
    return yield* readText(path.join(common ? path.resolve(resolved, common) : resolved, "config"));
  });

  const [vercelJson, packageJson, config] = yield* Effect.all(
    [
      readText(path.join(root, ".vercel", "project.json")),
      readText(path.join(root, "package.json")),
      gitConfig,
    ],
    { concurrency: "unbounded" },
  );
  const origin = config === null ? null : originUrl(config);
  const names = [path.basename(root), readJsonField(packageJson, "name")]
    .filter((name): name is string => name !== null)
    .map(normalizeName)
    .filter((name) => name.length > 0);
  return {
    vercelProjectId: readJsonField(vercelJson, "projectId"),
    repository: origin === null ? null : repositorySlug(origin),
    names: [...new Set(names)],
  } satisfies LocalProjectHints;
});
