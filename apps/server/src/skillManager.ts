// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- bounded archive download and filesystem link management.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import {
  AgentToolsListError,
  type SkillManagerInput,
  type SkillManagerItem,
  type SkillManagerResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Tar from "tar";
import { parse } from "yaml";

type Entry = Pick<SkillManagerItem, "source" | "name" | "description" | "digest" | "packageName">;
type Candidate = Entry & { folder: string };
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const optional = async <T>(promise: Promise<T>) =>
  promise.catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
const limit = 32 * 1024 * 1024;
const tooLarge = "Repository too large. Use a local skills folder.";

async function repository(source: string, temp: string) {
  const repo = /^(?:https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+?)\/?$/.exec(source);
  if (!repo || repo[2] === ".." || repo[2] === ".")
    throw new Error("Use a public GitHub owner/repository or an absolute folder path.");
  const response = await fetch(
    "https://codeload.github.com/" +
      repo[1] +
      "/" +
      repo[2]?.replace(/\.git$/, "") +
      "/tar.gz/HEAD",
    { redirect: "error", signal: AbortSignal.timeout(25000) },
  );
  if (!response.ok || !response.body) throw new Error("Could not download " + source);
  const file = NodePath.join(temp, "archive.tar.gz");
  let bytes = 0;
  const out = await NodeFSP.open(file, "wx");
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw new Error("Repository download exceeds 32 MiB.");
      await out.writeFile(chunk);
    }
  } finally {
    await out.close();
  }
  // tar inflates its whole read buffer before its filter runs, so the size is bounded here.
  const expanded = NodePath.join(temp, "archive.tar");
  let expandedBytes = 0;
  await NodeStreamPromises.pipeline(
    NodeFS.createReadStream(file),
    NodeZlib.createGunzip(),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        expandedBytes += chunk.byteLength;
        if (expandedBytes > limit * 4) throw new Error(tooLarge);
        yield chunk;
      }
    },
    NodeFS.createWriteStream(expanded, { flags: "wx" }),
  );
  const cwd = NodePath.join(temp, "source");
  await NodeFSP.mkdir(cwd);
  let files = 0;
  let rejected = false;
  await Tar.x({
    file: expanded,
    cwd,
    strip: 1,
    strict: true,
    filter: (path, item) => {
      if (
        !("type" in item) ||
        item.type !== "File" ||
        path.includes("\\") ||
        path.split("/").includes("..")
      )
        return false;
      if (++files > 20000) {
        rejected = true;
        return false;
      }
      return true;
    },
  });
  if (rejected) throw new Error(tooLarge);
  return cwd;
}

async function scan(source: string, temp: string) {
  const found: Candidate[] = [];
  let visited = 0;
  async function walk(
    dir: string,
    depth: number,
    inside = false,
    packageName?: string,
  ): Promise<string> {
    if (++visited > 12000) throw new Error("Too many files in skills source.");
    const hash = NodeCrypto.createHash("sha256");
    const names = (await NodeFSP.readdir(dir)).sort();
    const skill = !inside && names.includes("SKILL.md");
    for (const name of names) {
      if ([".git", "node_modules"].includes(name)) continue;
      const path = NodePath.join(dir, name);
      const stat = await NodeFSP.lstat(path);
      if (stat.isSymbolicLink()) {
        if (inside || skill) throw new Error("Skills cannot include symlinks: " + name);
        continue;
      }
      if (stat.isDirectory() && depth < 15) {
        hash.update(
          JSON.stringify([name, await walk(path, depth + 1, inside || skill, packageName)]),
        );
      } else if (skill || inside) {
        if (!stat.isFile() || stat.size > limit)
          throw new Error("Unsupported or oversized skill file.");
        hash
          .update(JSON.stringify([name, stat.size, stat.mode & 0o111]))
          .update(await NodeFSP.readFile(path));
      }
    }
    const digest = hash.digest("hex");
    if (skill) {
      const text = await NodeFSP.readFile(NodePath.join(dir, "SKILL.md"), "utf8");
      const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
      const meta: unknown = front ? parse(front, { maxAliasCount: 0 }) : null;
      const name =
        meta && typeof meta === "object" && "name" in meta && typeof meta.name === "string"
          ? meta.name
          : NodePath.basename(dir);
      const description =
        meta &&
        typeof meta === "object" &&
        "description" in meta &&
        typeof meta.description === "string"
          ? meta.description
          : "";
      if (validName.test(name))
        found.push({
          name,
          description: description.slice(0, 400),
          source,
          digest,
          ...(packageName ? { packageName } : {}),
          folder: dir,
        });
    }
    return digest;
  }
  if (source.startsWith("intent:")) {
    const project = source.slice(7);
    if (!NodePath.isAbsolute(project)) throw new Error("Enter the absolute project directory.");
    const modules = NodePath.join(project, "node_modules");
    for (const name of await NodeFSP.readdir(modules)) {
      if (name.startsWith(".")) continue;
      const packages = name.startsWith("@")
        ? (await NodeFSP.readdir(NodePath.join(modules, name))).map((child) =>
            NodePath.join(name, child),
          )
        : [name];
      for (const pkg of packages) {
        const dir = NodePath.join(modules, pkg, "skills");
        if ((await optional(NodeFSP.lstat(dir)))?.isDirectory()) await walk(dir, 0, false, pkg);
      }
    }
  } else await walk(NodePath.isAbsolute(source) ? source : await repository(source, temp), 0);
  return found;
}

export async function runSkillManager(
  stateDir: string,
  input: SkillManagerInput,
  home = NodeOS.homedir(),
): Promise<SkillManagerResult> {
  const root = NodePath.join(stateDir, "skill-library");
  await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
  const saved = new Map<string, Entry>();
  for (const name of await NodeFSP.readdir(root)) {
    if (!validName.test(name)) continue;
    const file = await optional(
      NodeFSP.readFile(NodePath.join(root, name, "metadata.json"), "utf8"),
    );
    if (!file) continue;
    const row: Entry = JSON.parse(file);
    if (row.name === name) saved.set(name, row);
  }
  const warnings: string[] = [];
  const items: SkillManagerItem[] = [];
  const links = (name: string) => [
    NodePath.join(home, ".claude", "skills", name),
    NodePath.join(home, ".agents", "skills", name),
  ];
  const folder = (name: string) => NodePath.join(root, name, "content");
  async function linkState(name: string) {
    const states = await Promise.all(
      links(name).map(async (path) => {
        const stat = await optional(NodeFSP.lstat(path));
        if (!stat) return "missing";
        return stat.isSymbolicLink() &&
          NodePath.resolve(await NodeFSP.readlink(path)) === folder(name)
          ? "ours"
          : "foreign";
      }),
    );
    return states;
  }
  async function toggle(name: string, on: boolean) {
    const states = await linkState(name);
    if (states.includes("foreign")) throw new Error("Existing skill with that name: " + name);
    for (const [index, path] of links(name).entries()) {
      if (on && states[index] === "missing") {
        await NodeFSP.mkdir(NodePath.join(path, ".."), { recursive: true });
        await NodeFSP.symlink(folder(name), path, "junction");
      } else if (!on && states[index] === "ours") await NodeFSP.unlink(path);
    }
  }
  const requests = input.selections ?? [];
  const changed = input.action === "enable" || input.action === "disable";
  if (changed) {
    for (const item of requests) {
      if (saved.get(item.name)?.digest !== item.digest)
        throw new Error("Skill changed. Refresh and try again.");
      await toggle(item.name, input.action === "enable");
    }
  }
  const sources =
    input.action === "check"
      ? [...new Set([...saved.values()].map((row) => row.source))]
      : input.action === "scan" || input.action === "install"
        ? [input.source?.trim() ?? ""]
        : [];
  for (const source of sources) {
    const temp = await NodeFSP.mkdtemp(NodePath.join(root, ".scan-"));
    try {
      const candidates = await scan(source, temp);
      const counts = new Map<string, number>();
      for (const item of candidates) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
      for (const { folder: dir, ...row } of candidates) {
        const prev = saved.get(row.name);
        const states = await linkState(row.name);
        const conflict =
          counts.get(row.name) !== 1 ||
          states.includes("foreign") ||
          (prev && (prev.source !== row.source || prev.packageName !== row.packageName));
        const status = conflict
          ? "conflict"
          : !prev
            ? "new"
            : prev.digest === row.digest
              ? "installed"
              : "update";
        if (input.action === "install" && requests.some((x) => x.name === row.name)) {
          if (conflict || !requests.some((x) => x.name === row.name && x.digest === row.digest))
            throw new Error("Source changed or skill name conflicts. Scan again.");
          const staged = NodePath.join(temp, "next");
          await NodeFSP.mkdir(staged);
          await NodeFSP.cp(dir, NodePath.join(staged, "content"), {
            recursive: true,
            filter: (p) => ![".git", "node_modules"].includes(NodePath.basename(p)),
          });
          const [copied] = await scan(NodePath.join(staged, "content"), temp);
          if (copied?.digest !== row.digest)
            throw new Error("The files changed while copying. Scan again.");
          await NodeFSP.writeFile(NodePath.join(staged, "metadata.json"), JSON.stringify(row));
          const dest = NodePath.join(root, row.name);
          const backup = NodePath.join(temp, "old-" + row.name);
          if (prev) await NodeFSP.rename(dest, backup);
          try {
            await NodeFSP.rename(staged, dest);
          } catch (error) {
            if (prev) await NodeFSP.rename(backup, dest);
            throw error;
          }
          if (!prev) await toggle(row.name, true);
          saved.set(row.name, row);
        } else if (
          input.action === "scan" ||
          (input.action === "check" && status !== "installed")
        ) {
          items.push({ ...row, enabled: states.every((x) => x === "ours"), status });
        }
      }
      if (
        input.action === "install" &&
        requests.some((r) => !candidates.some((x) => x.name === r.name))
      )
        throw new Error("Selected skill is no longer in the source.");
    } catch (error) {
      if (input.action !== "check") throw error;
      warnings.push("Could not check " + source);
    } finally {
      await NodeFSP.rm(temp, { recursive: true, force: true });
    }
  }
  if (input.action !== "scan" && input.action !== "check") {
    for (const row of saved.values()) {
      const states = await linkState(row.name);
      items.push({
        ...row,
        enabled: states.every((x) => x === "ours"),
        status: states.includes("foreign") ? "conflict" : "installed",
      });
    }
  }
  return { items, warnings };
}

const writes = Semaphore.makeUnsafe(1);
export const manageSkills = Effect.fn("SkillManager.manage")(function* (
  stateDir: string,
  input: SkillManagerInput,
) {
  const work = Effect.tryPromise({
    try: () => runSkillManager(stateDir, input),
    catch: (error) =>
      new AgentToolsListError({
        message: error instanceof Error ? error.message : "Could not manage skills.",
      }),
  });
  return yield* input.action === "check" || input.action === "scan" || input.action === "list"
    ? work
    : writes.withPermits(1)(Effect.uninterruptible(work));
});
