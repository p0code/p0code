// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { StorageUsage } from "@t3tools/contracts";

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

async function indexedBlobs(cache: string) {
  const blobs = new Set<string>();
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
            blobs.add(Buffer.from(data.integrity.slice(7), "base64").toString("hex"));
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
    for (const digest of await indexedBlobs(cache).catch(() => [])) {
      const file = NodePath.join(
        cache,
        "content-v2",
        "sha512",
        digest.slice(0, 2),
        digest.slice(2, 4),
        digest.slice(4),
      );
      await add({ platform, base, file, owner, digest, bytes: 0, directory: false });
    }
  }
  for (const name of ["agent-device", "expo-device-hub"]) {
    const parent = NodePath.join(base, "tools", name);
    for (const entry of await children(parent).catch(() => [])) {
      if (!entry.isDirectory() || !/^\d+\.\d+\.\d+$/.test(entry.name)) continue;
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

async function purgeCandidate(candidate: Candidate, busy: (file: string) => Promise<boolean>) {
  if (await busy(candidate.file)) return 0;
  const bytes = await inspect(candidate).catch(() => null);
  if (
    bytes === null ||
    bytes !== candidate.bytes ||
    !(await unused(candidate.owner, candidate.platform)) ||
    (await busy(candidate.file))
  )
    return 0;
  if (
    !(await plain(candidate.base)) ||
    !(await plain(candidate.file)) ||
    !(await outsideRepository(NodePath.dirname(candidate.file)))
  )
    return 0;
  // Claim the exact entry before the final verification. A concurrent reinstall
  // can populate the original name without ever becoming the deletion target.
  const holding = await NodeFSP.mkdtemp(NodePath.join(candidate.base, ".agent-purge-"));
  const claimed = NodePath.join(holding, "entry");
  try {
    await NodeFSP.rename(candidate.file, claimed);
    const available = (await unused(holding, candidate.platform)) && !(await busy(candidate.file));
    const verified = available
      ? await inspect({ ...candidate, file: claimed }).catch(() => null)
      : null;
    if (verified !== bytes) {
      // Keep both entries if another installer has already published a replacement.
      const occupied = await NodeFSP.lstat(candidate.file).then(
        () => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
      );
      if (occupied || !(await plain(NodePath.dirname(candidate.file))))
        throw new Error("Could not restore claimed cache entry");
      if (candidate.directory) await NodeFSP.rename(claimed, candidate.file);
      else {
        await NodeFSP.link(claimed, candidate.file);
        await NodeFSP.unlink(claimed);
      }
      return 0;
    }
    if (candidate.directory) await NodeFSP.rm(claimed, { recursive: true });
    else await NodeFSP.unlink(claimed);
    return bytes;
  } finally {
    // Never recursively clean a holding directory after a failed verification.
    await NodeFSP.rmdir(holding);
  }
}

export async function purgeAgentStorage(
  candidates: readonly Candidate[],
  busy: (file: string) => Promise<boolean>,
) {
  let bytesFreed = 0;
  let failed = false;
  for (const candidate of candidates) {
    // Each entry is verified on its own, so one that fails does not stop the rest.
    try {
      bytesFreed += await purgeCandidate(candidate, busy);
    } catch {
      failed = true;
    }
  }
  return { bytesFreed, failed };
}
