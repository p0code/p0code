// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Folders a reinstall or rebuild brings back. Edit this list to nuke more or less. */
export const DEPENDENCY_FOLDER_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".next",
  ".turbo",
  ".venv",
]);

function realHome() {
  const home = NodePath.resolve(NodeOS.homedir());
  try {
    return NodeFS.realpathSync(home);
  } catch {
    return home;
  }
}

/** True for the root and the home folder, or any folder above them. Takes a real path. */
export function tooBroad(root: string) {
  // Both spellings, or a linked home folder would slip past.
  return (
    root === NodePath.dirname(root) ||
    [NodePath.resolve(NodeOS.homedir()), realHome()].some(
      (home) => root === home || home.startsWith(root + NodePath.sep),
    )
  );
}

/**
 * Finds dependency folders under each root, without descending into them or into other hidden
 * folders (`.git`, `.cache`, …), and without following links or crossing onto another drive.
 */
export async function findDependencyFolders(roots: readonly string[]) {
  const found = new Set<string>();
  const visited = new Set<string>();
  async function visit(directory: string, device: number) {
    if (visited.has(directory)) return;
    visited.add(directory);
    const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = NodePath.join(directory, entry.name);
      const isDependency = DEPENDENCY_FOLDER_NAMES.has(entry.name);
      if (!isDependency && entry.name.startsWith(".")) continue;
      // A folder on another drive is a mount (a Docker volume, say); leave it alone.
      const stat = await NodeFSP.lstat(child).catch(() => null);
      if (stat?.dev !== device) continue;
      if (isDependency) found.add(child);
      else await visit(child, device);
    }
  }
  for (const root of roots) {
    const real = await NodeFSP.realpath(root).catch(() => null);
    if (real === null || tooBroad(real)) continue;
    const stat = await NodeFSP.stat(real).catch(() => null);
    if (stat?.isDirectory()) await visit(real, stat.dev);
  }
  return [...found];
}

async function freeBytes(folder: string) {
  const stat = await NodeFSP.statfs(NodePath.dirname(folder)).catch(() => null);
  return stat === null
    ? null
    : { device: (await NodeFSP.stat(folder)).dev, bytes: stat.bavail * stat.bsize };
}

/**
 * Deletes the folders and reports the free space gained on their drives. That counts space
 * actually returned to the disk, so pnpm files still linked from its store do not count.
 */
export async function deleteDependencyFolders(folders: readonly string[]) {
  const before = new Map<number, { folder: string; bytes: number }>();
  for (const folder of folders) {
    const free = await freeBytes(folder).catch(() => null);
    if (free !== null && !before.has(free.device))
      before.set(free.device, { folder, bytes: free.bytes });
  }
  let removed = 0;
  let failed = 0;
  for (const folder of folders) {
    try {
      // A link or mount put in its place since the scan points somewhere else; leave it.
      const stat = await NodeFSP.lstat(folder);
      if (!stat.isDirectory() || stat.dev !== (await NodeFSP.lstat(NodePath.dirname(folder))).dev)
        continue;
      await NodeFSP.rm(folder, { recursive: true, force: true, maxRetries: 2 });
      removed++;
    } catch {
      failed++;
    }
  }
  let bytesFreed = 0;
  for (const { folder, bytes } of before.values()) {
    const after = await NodeFSP.statfs(NodePath.dirname(folder)).catch(() => null);
    if (after !== null) bytesFreed += Math.max(0, after.bavail * after.bsize - bytes);
  }
  return { removed, failed, bytesFreed };
}
