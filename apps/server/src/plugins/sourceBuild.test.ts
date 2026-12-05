// @effect-diagnostics nodeBuiltinImport:off -- Fixtures are real files and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { copySource, installFilters, parseRepositorySource, sourceEntry } from "./sourceBuild.ts";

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
