// @effect-diagnostics nodeBuiltinImport:off -- Fixtures are real files and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildFromSource,
  copySource,
  installFilters,
  parseRepositorySource,
  type Run,
  sourceEntry,
} from "./sourceBuild.ts";

describe("plugin source build", () => {
  it("names each workspace dependency so pnpm installs its dependencies too", () => {
    expect(
      installFilters({
        dependencies: { "@t3tools/plugin-api": "workspace:*", effect: "catalog:" },
        devDependencies: { "@t3tools/shared": "workspace:*", "--evil": "workspace:*" },
      }),
    ).toEqual([
      "--filter",
      "./plugins/_sideload...",
      "--filter",
      "@t3tools/plugin-api...",
      "--filter",
      "@t3tools/shared...",
    ]);
  });

  it("finds the package entry and keeps it inside the folder", () => {
    expect(sourceEntry({ exports: { ".": { import: "./src/main.ts" } } })).toBe("./src/main.ts");
    expect(sourceEntry({})).toBe("./src/index.ts");
    expect(() => sourceEntry({ main: "../outside.ts" })).toThrow("outside the plugin folder");
  });

  it("builds only repository sources, never release URLs or option-like refs", () => {
    expect(parseRepositorySource("owner/repo@v2")).toEqual({
      url: "https://github.com/owner/repo",
      ref: "v2",
    });
    expect(parseRepositorySource("https://github.com/owner/repo.git")).toEqual({
      url: "https://github.com/owner/repo",
      ref: undefined,
    });
    expect(parseRepositorySource("https://github.com/o/r/releases/download/v1/p.zip")).toBeNull();
    expect(parseRepositorySource("owner/repo@--upload-pack=x")).toBeNull();
  });
});

describe("plugin source copy", () => {
  it("leaves out pnpm configuration and refuses symlinks", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-copy-test-"));
    try {
      const from = NodePath.join(dir, "plugin");
      await NodeFSP.mkdir(from);
      for (const name of ["index.ts", ".npmrc", ".pnpmfile.cjs", "pnpm-workspace.yaml"])
        await NodeFSP.writeFile(NodePath.join(from, name), "");
      await copySource(from, NodePath.join(dir, "copy"));
      expect(await NodeFSP.readdir(NodePath.join(dir, "copy"))).toEqual(["index.ts"]);
      await NodeFSP.symlink(NodePath.join(dir, "victim"), NodePath.join(from, ".p0-entry.mjs"));
      await expect(copySource(from, NodePath.join(dir, "again"))).rejects.toThrow("symlink");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin source build steps", () => {
  const fixture = async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-build-test-"));
    const source = NodePath.join(dir, "source");
    await NodeFSP.mkdir(source);
    await NodeFSP.writeFile(NodePath.join(source, "package.json"), "{}");
    const calls: Array<{ command: string; args: ReadonlyArray<string>; cwd: string }> = [];
    // Stands in for git and pnpm: makes the clone's .git folder and the bundle esbuild would write.
    const exec: Run = async (command, args, { cwd }) => {
      calls.push({ command, args, cwd });
      if (args[0] === "clone")
        await NodeFSP.mkdir(NodePath.join(args.at(-1)!, ".git"), { recursive: true });
      const outfile = args.find((arg) => arg.startsWith("--outfile="));
      if (outfile)
        await NodeFSP.writeFile(outfile.slice("--outfile=".length), "export default {};");
      return "";
    };
    return { dir, source, calls, exec };
  };

  it("never runs plugin code for a manifest: source without manifest.json is refused", async () => {
    const { dir, source, calls, exec } = await fixture();
    try {
      await expect(buildFromSource(source, dir, exec)).rejects.toThrow("manifest.json");
      expect(calls).toEqual([]);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("builds in a clone of P0_PLUGIN_TOOLCHAIN and leaves that checkout untouched", async () => {
    const { dir, source, calls, exec } = await fixture();
    const checkout = NodePath.join(dir, "checkout");
    const sideload = NodePath.join(checkout, "plugins", "_sideload", "mine.ts");
    await NodeFSP.mkdir(NodePath.dirname(sideload), { recursive: true });
    await NodeFSP.writeFile(sideload, "keep");
    await NodeFSP.writeFile(NodePath.join(source, "manifest.json"), '{"id":"zz"}');
    vi.stubEnv("P0_PLUGIN_TOOLCHAIN", checkout);
    try {
      const bundle = await buildFromSource(source, dir, exec);
      expect(bundle.manifest).toBe('{"id":"zz"}');
      expect(new TextDecoder().decode(bundle.code)).toBe("export default {};");
      expect(await NodeFSP.readFile(sideload, "utf8")).toBe("keep");
      expect(calls.some((call) => call.cwd.startsWith(checkout))).toBe(false);
      expect(calls[0]?.args).toContain(NodeURL.pathToFileURL(checkout).href);
      const toolchain = NodePath.join(dir, "plugin-toolchain");
      expect(calls.filter((call) => call.command === "pnpm").map((call) => call.cwd)).toEqual([
        toolchain,
        toolchain,
      ]);
    } finally {
      vi.unstubAllEnvs();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
