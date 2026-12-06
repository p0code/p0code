// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { StorageUsage } from "@t3tools/contracts";
import DEVICE_TOOL_VERSIONS from "./device/deviceToolVersions.json" with { type: "json" };

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const fingerprintFile = ".p0code-install-sha256";
const commandOptions = { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 };
const allocated = (stat: Awaited<ReturnType<typeof NodeFSP.lstat>>) =>
  Number.isFinite(Number(stat.blocks)) ? Number(stat.blocks) * 512 : Number(stat.size);

async function hashFile(file: string, algorithm: string) {
  const handle = await NodeFSP.open(file, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const hash = NodeCrypto.createHash(algorithm);
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function fingerprint(root: string) {
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  const device = (await NodeFSP.lstat(root)).dev;
  async function visit(directory: string) {
    for (const name of (await NodeFSP.readdir(directory)).toSorted()) {
      if (directory === root && name === fingerprintFile) continue;
      if (name.toLowerCase() === ".git") throw new Error("Nested repository");
      const file = NodePath.join(directory, name);
      const stat = await NodeFSP.lstat(file);
      if (stat.dev !== device) throw new Error("Nested mount");
      let contents: string;
      if (stat.isDirectory()) contents = "directory";
      else if (stat.isSymbolicLink()) contents = await NodeFSP.readlink(file);
      else if (stat.isFile()) contents = await hashFile(file, "sha256");
      else throw new Error("Unexpected install entry");
      hash.update(JSON.stringify([NodePath.relative(root, file), stat.mode, contents]));
      if (stat.isDirectory() || stat.nlink === 1) bytes += allocated(stat);
      if (stat.isDirectory()) await visit(file);
    }
  }
  await visit(root);
  return { digest: hash.digest("hex"), bytes };
}

export async function recordDeviceInstall(root: string) {
  await NodeFSP.writeFile(NodePath.join(root, fingerprintFile), (await fingerprint(root)).digest, {
    flag: "wx",
  });
}

export async function measureStorage(base: string, platform = HostProcess.Platform.defaultValue()) {
  const sizes: StorageUsage["sizes"] = { caches: 0, tools: 0, worktrees: 0, userdata: 0, other: 0 };
  const result = { ...sizes };
  const seen = new Set<string>();
  const root = await NodeFSP.realpath(base);
  if (root === NodePath.dirname(root)) throw new Error("Invalid storage root");
  const device = (await NodeFSP.stat(root)).dev;
  // du uses the platform filesystem walker and counts hard links once across categories.
  // Request directory totals only, so output stays bounded for large worktrees.
  const categoryFor = (name: string): keyof typeof sizes => {
    if (name === "scratch") return "worktrees";
    if (name === "dev") return "userdata";
    if (name === "caches" || name === "tools" || name === "worktrees" || name === "userdata")
      return name;
    return "other";
  };
  if (platform === "darwin" || platform === "linux") {
    // du exits 1 when it cannot read some folder, and still totals everything else.
    const { stdout } = await exec("/usr/bin/du", ["-kx", "-d", "1", root], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    }).catch((error: NodeChildProcess.ExecFileException & { stdout?: string }) => {
      if (error.code === 1 && error.stdout) return { stdout: error.stdout };
      throw error;
    });
    let total: number | undefined;
    for (const line of stdout.trimEnd().split("\n")) {
      const match = /^(\d+)\t(.+)$/.exec(line);
      if (!match) throw new Error("Incomplete storage measurement");
      const [, blocks, target] = match;
      const bytes = Number(blocks) * 1024;
      if (target === root) total = bytes;
      else if (target && NodePath.dirname(target) === root)
        result[categoryFor(NodePath.basename(target))] += bytes;
    }
    if (total === undefined) throw new Error("Incomplete storage measurement");
    result.other = Math.max(
      0,
      total - result.caches - result.tools - result.userdata - result.worktrees,
    );
    return result;
  }
  async function visit(file: string, category: keyof typeof sizes) {
    const stat = await NodeFSP.lstat(file);
    if (stat.dev !== device) return;
    if (stat.nlink > 1 && !stat.isDirectory()) {
      const key = String(stat.ino);
      if (seen.has(key)) return;
      seen.add(key);
    }
    result[category] += allocated(stat);
    if (stat.isDirectory()) {
      const children = await NodeFSP.readdir(file);
      for (const name of children) await visit(NodePath.join(file, name), category);
    }
  }
  for (const name of await NodeFSP.readdir(root)) {
    await visit(NodePath.join(root, name), categoryFor(name));
  }
  result.other += allocated(await NodeFSP.stat(root));
  return result;
}

interface Candidate {
  readonly platform: NodeJS.Platform;
  readonly base: string;
  readonly file: string;
  readonly owner: string;
  readonly digest: string;
  readonly directory: boolean;
  readonly bytes: number;
  /** npm index entries that point at this download; left behind, npm would fail reading them once. */
  readonly index?: readonly string[];
}

async function plain(file: string) {
  return (await NodeFSP.realpath(file)) === file;
}

// An app home can itself be inside a project, or contain nested repositories.
async function outsideRepository(directory: string) {
  for (let dir = directory; ; dir = NodePath.dirname(dir)) {
    if (
      await NodeFSP.lstat(NodePath.join(dir, ".git")).then(
        () => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
      )
    )
      return false;
    if (
      await NodeFSP.lstat(NodePath.join(dir, "HEAD")).then(
        () => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
      )
    )
      return false;
    if (dir === NodePath.dirname(dir)) return true;
  }
}

// lsof returns 1 with empty output when there are no matching descriptors.
// Retain everything on unsupported hosts, timeouts, and inspection errors.
async function unused(directory: string, platform: NodeJS.Platform) {
  if (platform !== "darwin" && platform !== "linux") return false;
  const lsof = platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  try {
    const ps = await exec("/bin/ps", ["-axww", "-o", "command="], commandOptions);
    if (!ps.stdout.trim() || ps.stdout.includes(directory)) return false;
    await exec(lsof, ["-nP", "-F", "p", "+D", directory], commandOptions);
    return false;
  } catch (e) {
    return (
      e instanceof Error &&
      "cmd" in e &&
      String(e.cmd).startsWith(lsof + " ") &&
      "code" in e &&
      e.code === 1 &&
      "stderr" in e &&
      e.stderr === "" &&
      "stdout" in e &&
      e.stdout === ""
    );
  }
}

async function children(directory: string) {
  if (!(await plain(directory))) return [];
  return NodeFSP.readdir(directory, { withFileTypes: true });
}

/** Each npm registry download in the cache, with the index files that point at it. */
async function indexedBlobs(cache: string) {
  const blobs = new Map<string, string[]>();
  const index = NodePath.join(cache, "index-v5");
  for (const a of await children(index)) {
    if (!a.isDirectory() || !/^[0-9a-f]{2}$/.test(a.name)) continue;
    for (const b of await children(NodePath.join(index, a.name))) {
      if (!b.isDirectory() || !/^[0-9a-f]{2}$/.test(b.name)) continue;
      const bucket = NodePath.join(index, a.name, b.name);
      for (const entry of await children(bucket)) {
        if (!entry.isFile() || !/^[0-9a-f]+$/.test(entry.name)) continue;
        const file = NodePath.join(bucket, entry.name);
        if (!(await plain(file))) continue;
        for (const line of (await NodeFSP.readFile(file, "utf8")).split("\n")) {
          const tab = line.indexOf("\t");
          if (tab < 0) continue;
          const data = JSON.parse(line.slice(tab + 1)) as { key?: unknown; integrity?: unknown };
          if (
            typeof data.key !== "string" ||
            !data.key.startsWith("make-fetch-happen:request-cache:https://registry.npmjs.org/")
          )
            continue;
          if (
            typeof data.integrity === "string" &&
            /^sha512-[A-Za-z0-9+/]{86}==$/.test(data.integrity)
          ) {
            const digest = Buffer.from(data.integrity.slice(7), "base64").toString("hex");
            const files = blobs.get(digest) ?? [];
            if (!files.includes(file)) files.push(file);
            blobs.set(digest, files);
          }
        }
      }
    }
  }
  return blobs;
}

async function inspect(candidate: Candidate) {
  const { file, directory, digest } = candidate;
  if (!(await plain(file)) || !(await outsideRepository(NodePath.dirname(file)))) return null;
  const stat = await NodeFSP.lstat(file);
  if (directory) {
    const marker = NodePath.join(file, fingerprintFile);
    if (
      !stat.isDirectory() ||
      !(await plain(marker)) ||
      (await NodeFSP.readFile(marker, "utf8")) !== digest
    )
      return null;
    const observed = await fingerprint(file);
    return observed.digest === digest
      ? observed.bytes + allocated(stat) + allocated(await NodeFSP.lstat(marker))
      : null;
  }
  return stat.isFile() && stat.nlink === 1 && (await hashFile(file, "sha512")) === digest
    ? allocated(stat)
    : null;
}

export async function planAgentPurge(
  base: string,
  busy: boolean,
  platform = HostProcess.Platform.defaultValue(),
) {
  const candidates: Candidate[] = [];
  if (
    base === NodePath.dirname(base) ||
    busy ||
    !(await plain(base)) ||
    !(await outsideRepository(base))
  )
    return candidates;
  const add = async (candidate: Candidate) => {
    const bytes = await inspect(candidate).catch(() => null);
    if (bytes !== null) candidates.push({ ...candidate, bytes });
  };
  const npm = NodePath.join(base, "caches", "npm");
  for (const entry of await children(npm).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const owner = NodePath.join(npm, entry.name);
    if (!(await unused(owner, platform))) continue;
    const cache = NodePath.join(owner, "_cacache");
    for (const [digest, index] of await indexedBlobs(cache).catch(
      () => new Map<string, string[]>(),
    )) {
      const file = NodePath.join(
        cache,
        "content-v2",
        "sha512",
        digest.slice(0, 2),
        digest.slice(2, 4),
        digest.slice(4),
      );
      await add({ platform, base, file, owner, digest, bytes: 0, directory: false, index });
    }
  }
  for (const name of ["agent-device", "expo-device-hub"] as const) {
    const parent = NodePath.join(base, "tools", name);
    for (const entry of await children(parent).catch(() => [])) {
      if (!entry.isDirectory() || !/^\d+\.\d+\.\d+$/.test(entry.name)) continue;
      // The current version may be launched at any moment without the install lock; keep it.
      if (entry.name === DEVICE_TOOL_VERSIONS[name]) continue;
      const file = NodePath.join(parent, entry.name);
      const marker = NodePath.join(file, fingerprintFile);
      if (!(await plain(marker).catch(() => false)) || !(await unused(file, platform))) continue;
      await add({
        platform,
        base,
        file,
        owner: file,
        digest: await NodeFSP.readFile(marker, "utf8"),
        bytes: 0,
        directory: true,
      });
    }
  }
  return candidates;
}

const HOLDING_PREFIX = ".agent-purge-";
const CLAIMS_FILE = "claims.json";

/** Puts a claimed entry back, unless something new already took its place. */
async function restore(claimed: string, file: string) {
  const occupied = await NodeFSP.lstat(file).then(
    () => true,
    (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
  );
  if (occupied || !(await plain(NodePath.dirname(file))))
    throw new Error(`Could not restore claimed cache entry ${file}`);
  if ((await NodeFSP.lstat(claimed)).isDirectory()) await NodeFSP.rename(claimed, file);
  else {
    // A link never replaces a file published in the meantime.
    await NodeFSP.link(claimed, file);
    await NodeFSP.unlink(claimed);
  }
}

/** Removes a holding directory once only its claim list is left; otherwise keeps it for recovery. */
async function releaseHolding(holding: string) {
  const left = await NodeFSP.readdir(holding);
  if (left.some((name) => name !== CLAIMS_FILE)) return false;
  await NodeFSP.rm(NodePath.join(holding, CLAIMS_FILE), { force: true });
  await NodeFSP.rmdir(holding);
  return true;
}

/**
 * Puts back entries an earlier purge could not restore because their place was taken then. Best
 * effort: an entry whose place is still taken stays held.
 */
async function restoreStranded(base: string) {
  for (const entry of await children(base)) {
    if (!entry.isDirectory() || !entry.name.startsWith(HOLDING_PREFIX)) continue;
    const holding = NodePath.join(base, entry.name);
    const claims = await NodeFSP.readFile(NodePath.join(holding, CLAIMS_FILE), "utf8")
      .then((text) => JSON.parse(text) as unknown)
      .catch(() => null);
    if (!Array.isArray(claims)) continue;
    for (const [index, file] of claims.entries()) {
      // Only paths this purge wrote, under the same home.
      if (typeof file !== "string" || !file.startsWith(base + NodePath.sep)) continue;
      await restore(NodePath.join(holding, String(index)), file).catch(() => {});
    }
    await releaseHolding(holding).catch(() => {});
  }
}

/**
 * Purges one owner's entries (an npm cache, or one tool version) with a single set of process,
 * thread and project checks, so a large cache is not inspected once per file.
 */
async function purgeOwner(
  group: readonly Candidate[],
  busy: (file: string) => Promise<boolean>,
): Promise<{ bytesFreed: number; failed: boolean }> {
  const { owner, platform, base } = group[0]!;
  const none = { bytesFreed: 0, failed: false };
  if (await busy(owner)) return none;
  const verified: Candidate[] = [];
  for (const candidate of group) {
    if ((await inspect(candidate).catch(() => null)) === candidate.bytes) verified.push(candidate);
  }
  if (verified.length === 0 || !(await unused(owner, platform)) || (await busy(owner))) return none;
  if (!(await plain(base))) return none;
  const ready: Candidate[] = [];
  for (const candidate of verified) {
    if (
      (await plain(candidate.file)) &&
      (await outsideRepository(NodePath.dirname(candidate.file)))
    )
      ready.push(candidate);
  }
  if (ready.length === 0) return none;
  // Claim the exact entries before the final verification. A concurrent reinstall
  // can populate an original name without ever becoming the deletion target.
  const holding = await NodeFSP.mkdtemp(NodePath.join(base, HOLDING_PREFIX));
  let bytesFreed = 0;
  let failed = false;
  try {
    await NodeFSP.writeFile(
      NodePath.join(holding, CLAIMS_FILE),
      JSON.stringify(ready.map((candidate) => candidate.file)),
    );
    const claimed: Array<{ candidate: Candidate; path: string }> = [];
    for (const [index, candidate] of ready.entries()) {
      const path = NodePath.join(holding, String(index));
      await NodeFSP.rename(candidate.file, path).then(
        () => claimed.push({ candidate, path }),
        () => {
          failed = true;
        },
      );
    }
    const available = (await unused(holding, platform)) && !(await busy(owner));
    for (const { candidate, path } of claimed) {
      try {
        const bytes = available
          ? await inspect({ ...candidate, file: path }).catch(() => null)
          : null;
        if (bytes !== candidate.bytes) {
          await restore(path, candidate.file);
          continue;
        }
        if (candidate.directory) await NodeFSP.rm(path, { recursive: true });
        else await NodeFSP.unlink(path);
        bytesFreed += bytes;
        for (const index of candidate.index ?? []) {
          if (await plain(index).catch(() => false)) await NodeFSP.unlink(index);
        }
      } catch {
        // Whatever could not be restored stays in the holding directory for the next purge.
        failed = true;
      }
    }
  } finally {
    // Never recursively clean a holding directory after a failed verification.
    if (!(await releaseHolding(holding).catch(() => false))) failed = true;
  }
  return { bytesFreed, failed };
}

export async function purgeAgentStorage(
  candidates: readonly Candidate[],
  busy: (file: string) => Promise<boolean>,
) {
  let bytesFreed = 0;
  let failed = false;
  if (candidates[0] !== undefined) await restoreStranded(candidates[0].base).catch(() => {});
  const owners = Map.groupBy(candidates, (candidate) => candidate.owner);
  for (const group of owners.values()) {
    // Each owner is verified on its own, so one that fails does not stop the rest.
    try {
      const result = await purgeOwner(group, busy);
      bytesFreed += result.bytesFreed;
      failed ||= result.failed;
    } catch {
      failed = true;
    }
  }
  return { bytesFreed, failed };
}
