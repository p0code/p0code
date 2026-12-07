// @effect-diagnostics nodeBuiltinImport:off
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import {
  measureStorage,
  planAgentPurge,
  purgeAgentStorage,
  recordDeviceInstall,
} from "./agentStorage.ts";
import DEVICE_TOOL_VERSIONS from "./device/deviceToolVersions.json" with { type: "json" };

let fixture: string;
let base: string;
const withProcessInspection = it.skipIf(
  !NodeFS.existsSync(
    HostProcess.Platform.defaultValue() === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof",
  ),
);
let install: string;
let blob: string;
let cache: string;
let indexFile: string;
const idle = async () => false;
beforeEach(async () => {
  fixture = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-storage-")),
  );
  base = NodePath.join(fixture, "home");
  install = NodePath.join(base, "tools/agent-device/1.0.0");
  await NodeFSP.mkdir(NodePath.join(install, "node_modules"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(install, "node_modules", "device.js"), "package contents");
  await recordDeviceInstall(install);
  const contents = "a cached package";
  const hash = NodeCrypto.createHash("sha512").update(contents).digest();
  const hex = hash.toString("hex");
  cache = NodePath.join(base, "caches/npm/codex/_cacache");
  blob = NodePath.join(cache, "content-v2/sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  await NodeFSP.mkdir(NodePath.dirname(blob), { recursive: true });
  await NodeFSP.writeFile(blob, contents);
  const bucket = NodePath.join(cache, "index-v5/aa/bb");
  await NodeFSP.mkdir(bucket, { recursive: true });
  indexFile = NodePath.join(bucket, "1234");
  await NodeFSP.writeFile(
    indexFile,
    "\nkey\t" +
      JSON.stringify({
        key: "make-fetch-happen:request-cache:https://registry.npmjs.org/codex",
        integrity: "sha512-" + hash.toString("base64"),
      }),
  );
});
afterEach(async () => {
  await NodeFSP.rm(fixture, { recursive: true, force: true });
});

withProcessInspection(
  "measures the home and reclaims only verified installations and downloads",
  async () => {
    await NodeFSP.mkdir(NodePath.join(base, "userdata"));
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "state.sqlite"), "keep");
    await NodeFSP.writeFile(NodePath.join(base, "caches", "acp-auth.json"), "keep");
    expect((await measureStorage(base)).userdata).toBeGreaterThan(0);
    const plan = await planAgentPurge(base, false);
    expect(plan.map((c) => c.file).sort()).toEqual([blob, install].sort());
    expect(await purgeAgentStorage(plan, idle)).toEqual({
      bytesFreed: plan.reduce((sum, c) => sum + c.bytes, 0),
      failed: false,
    });
    await expect(NodeFSP.stat(install)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(NodeFSP.stat(blob)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readFile(NodePath.join(base, "userdata/state.sqlite"), "utf8")).toBe(
      "keep",
    );
    expect(await NodeFSP.readFile(NodePath.join(base, "caches/acp-auth.json"), "utf8")).toBe(
      "keep",
    );
  },
);

withProcessInspection(
  "preserves tracked dependencies, added or edited files, and running threads",
  async () => {
    const plan = await planAgentPurge(base, false);
    expect(await planAgentPurge(base, true)).toEqual([]);
    expect(await purgeAgentStorage(plan, async () => true)).toEqual({
      bytesFreed: 0,
      failed: false,
    });
    await NodeFSP.writeFile(NodePath.join(install, "node_modules", "user-work.txt"), "unfinished");
    await NodeFSP.writeFile(blob, "edited");
    expect(await purgeAgentStorage(plan, idle)).toEqual({ bytesFreed: 0, failed: false });
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: base });
    NodeChildProcess.execFileSync("git", ["add", "tools"], { cwd: base });
    expect(await planAgentPurge(base, false)).toEqual([]);
    expect(
      await NodeFSP.readFile(NodePath.join(install, "node_modules/user-work.txt"), "utf8"),
    ).toBe("unfinished");
  },
);

withProcessInspection(
  "retains files with open descriptors and rejects symlinked ancestors after preview",
  async () => {
    const handle = await NodeFSP.open(blob, "r");
    try {
      expect((await planAgentPurge(base, false)).some((c) => c.file === blob)).toBe(false);
    } finally {
      await handle.close();
    }
    const plan = await planAgentPurge(base, false);
    const tools = NodePath.join(base, "tools");
    const other = NodePath.join(fixture, "outside");
    await NodeFSP.rename(tools, other);
    await NodeFSP.symlink(other, tools, "dir");
    expect(
      await purgeAgentStorage(
        plan.filter((c) => c.directory),
        idle,
      ),
    ).toEqual({ bytesFreed: 0, failed: false });
    expect(await NodeFSP.readFile(NodePath.join(install, "node_modules/device.js"), "utf8")).toBe(
      "package contents",
    );
  },
);

withProcessInspection(
  "revalidates a dependency changed while checking for running threads",
  async () => {
    const plan = (await planAgentPurge(base, false)).filter((candidate) => candidate.directory);
    expect(plan).toHaveLength(1);
    const newFile = NodePath.join(install, "untracked-work.txt");
    let checks = 0;
    expect(
      await purgeAgentStorage(plan, async () => {
        if (++checks === 2) await NodeFSP.writeFile(newFile, "keep");
        return false;
      }),
    ).toEqual({ bytesFreed: 0, failed: false });
    expect(await NodeFSP.readFile(newFile, "utf8")).toBe("keep");
  },
);

it("retains all candidates when process inspection is unavailable", async () => {
  expect(await planAgentPurge(base, false, "win32")).toEqual([]);
});

withProcessInspection("retains Copilot versions without installation fingerprints", async () => {
  const root = NodePath.join(base, "tools/github-copilot-cli");
  const versions = ["1.0.116", "1.0.117", "1.0.118", "1.0.119"];
  for (const version of versions) {
    const packageRoot = NodePath.join(root, version, "npm/lib/node_modules/@github/copilot");
    await NodeFSP.mkdir(packageRoot, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(packageRoot, "package.json"),
      JSON.stringify({ name: "@github/copilot", version }),
    );
  }
  const referenced = NodePath.join(root, "1.0.117/npm/bin/copilot");
  await NodeFSP.mkdir(NodePath.join(base, "userdata"));
  await NodeFSP.writeFile(
    NodePath.join(base, "userdata/settings.json"),
    JSON.stringify({ providerInstances: [{ settings: { commandPath: referenced } }] }),
  );
  const receipts = NodePath.join(base, "caches/acp-registry/package-installs");
  await NodeFSP.mkdir(receipts, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(receipts, "github-copilot-cli-fixture.json"),
    JSON.stringify({
      agentId: "github-copilot-cli",
      agentVersion: "1.0.117",
      executablePath: referenced,
    }),
  );
  await NodeFSP.symlink(NodePath.join(root, "1.0.116"), NodePath.join(root, "1.0.115"), "dir");
  const inUse = NodePath.join(root, "1.0.118/npm/lib/node_modules/@github/copilot/package.json");
  const handle = await NodeFSP.open(inUse, "r");
  try {
    // npm receipts identify a command, but cannot prove an old tree is unchanged.
    const plan = await planAgentPurge(base, false);
    expect(plan.map((candidate) => candidate.file).sort()).toEqual([blob, install].sort());
    expect((await purgeAgentStorage(plan, idle)).failed).toBe(false);
    expect((await NodeFSP.readdir(root)).sort()).toEqual(["1.0.115", ...versions]);
    expect((await handle.stat()).nlink).toBe(1);
    expect((await NodeFSP.lstat(NodePath.join(root, "1.0.115"))).isSymbolicLink()).toBe(true);
  } finally {
    await handle.close();
  }
});

withProcessInspection("preserves a pristine dependency added to Git after preview", async () => {
  const plan = await planAgentPurge(base, false);
  expect(plan).toHaveLength(2);
  NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: base });
  NodeChildProcess.execFileSync("git", ["add", "-f", "tools", "caches"], { cwd: base });
  expect(await purgeAgentStorage(plan, idle)).toEqual({ bytesFreed: 0, failed: false });
  expect(await NodeFSP.readFile(blob, "utf8")).toBe("a cached package");
  expect(await NodeFSP.readFile(NodePath.join(install, "node_modules/device.js"), "utf8")).toBe(
    "package contents",
  );
});

withProcessInspection("keeps cleaning after one entry fails", async () => {
  const plan = await planAgentPurge(base, false);
  expect(plan).toHaveLength(2);
  const result = await purgeAgentStorage(plan, async (file) => {
    if (file === plan[0]!.owner) throw new Error("inspection failed");
    return false;
  });
  expect(result).toEqual({ bytesFreed: plan[1]!.bytes, failed: true });
});

/** Adds another download to the npm cache, indexed under its own key. */
async function addDownload(contents: string) {
  const hash = NodeCrypto.createHash("sha512").update(contents).digest();
  const hex = hash.toString("hex");
  const file = NodePath.join(
    cache,
    "content-v2/sha512",
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4),
  );
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, contents);
  await NodeFSP.writeFile(
    NodePath.join(NodePath.dirname(indexFile), hex.slice(0, 8)),
    "\nkey\t" +
      JSON.stringify({
        key: `make-fetch-happen:request-cache:https://registry.npmjs.org/${contents}`,
        integrity: "sha512-" + hash.toString("base64"),
      }),
  );
  return file;
}

withProcessInspection("checks threads and projects once per cache, not once per file", async () => {
  const extra = await Promise.all(["one", "two", "three"].map(addDownload));
  const plan = await planAgentPurge(base, false);
  expect(plan.filter((candidate) => !candidate.directory)).toHaveLength(4);
  const checked: string[] = [];
  const result = await purgeAgentStorage(plan, async (file) => {
    checked.push(file);
    return false;
  });
  expect(result.failed).toBe(false);
  for (const file of [blob, ...extra])
    await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  // Three checks (before, before claiming, after claiming) for each owner: the cache and the tool.
  expect(checked).toHaveLength(6);
});

withProcessInspection("removes the npm index entries of a purged download", async () => {
  const plan = await planAgentPurge(base, false);
  expect((await purgeAgentStorage(plan, idle)).failed).toBe(false);
  // npm would otherwise find the entry and fail once reading the missing content.
  await expect(NodeFSP.stat(indexFile)).rejects.toMatchObject({ code: "ENOENT" });
});

withProcessInspection("keeps the device tool version p0code currently uses", async () => {
  const current = NodePath.join(base, "tools/agent-device", DEVICE_TOOL_VERSIONS["agent-device"]);
  await NodeFSP.mkdir(NodePath.join(current, "node_modules"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(current, "node_modules", "device.js"), "current");
  await recordDeviceInstall(current);
  expect((await planAgentPurge(base, false)).map((candidate) => candidate.file)).not.toContain(
    current,
  );
});

withProcessInspection(
  "keeps an entry it cannot put back and restores it on the next purge",
  async () => {
    const plan = (await planAgentPurge(base, false)).filter((candidate) => candidate.directory);
    let checks = 0;
    const occupant = NodePath.join(install, "replacement.txt");
    const result = await purgeAgentStorage(plan, async () => {
      // After the claim, report a running thread while a new install takes the old place.
      if (++checks === 3) {
        await NodeFSP.mkdir(install);
        await NodeFSP.writeFile(occupant, "new install");
        return true;
      }
      return false;
    });
    expect(result).toEqual({ bytesFreed: 0, failed: true });
    expect(await NodeFSP.readFile(occupant, "utf8")).toBe("new install");
    await NodeFSP.rm(install, { recursive: true });
    await purgeAgentStorage(plan, async () => true);
    expect(await NodeFSP.readFile(NodePath.join(install, "node_modules/device.js"), "utf8")).toBe(
      "package contents",
    );
    expect(
      (await NodeFSP.readdir(base)).filter((name) => name.startsWith(".agent-purge-")),
    ).toEqual([]);
  },
);

it.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "measures the rest of the home around an unreadable folder",
  async () => {
    const locked = NodePath.join(base, "userdata", "locked");
    await NodeFSP.mkdir(locked, { recursive: true });
    await NodeFSP.chmod(locked, 0);
    try {
      expect((await measureStorage(base)).tools).toBeGreaterThan(0);
    } finally {
      await NodeFSP.chmod(locked, 0o755);
    }
  },
);
