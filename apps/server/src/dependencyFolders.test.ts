// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { deleteDependencyFolders, findDependencyFolders } from "./dependencyFolders.ts";

let base: string;
beforeEach(async () => {
  base = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dependency-folders-")),
  );
});
afterEach(() => NodeFSP.rm(base, { recursive: true, force: true }));

const mkdir = (...parts: string[]) =>
  NodeFSP.mkdir(NodePath.join(base, ...parts), { recursive: true });

it("finds dependency folders across a monorepo without entering them or hidden folders", async () => {
  await mkdir("project", "node_modules", "dep", "node_modules");
  await mkdir("project", "apps", "web", "node_modules");
  await mkdir("project", "apps", "web", ".next");
  await mkdir("project", ".git", "node_modules");
  await mkdir("project", "src");
  await mkdir("outside", "node_modules");
  await NodeFSP.symlink(NodePath.join(base, "outside"), NodePath.join(base, "project", "linked"));

  const found = await findDependencyFolders([
    NodePath.join(base, "project"),
    NodePath.join(base, "project", "apps"),
  ]);

  expect(found.toSorted()).toEqual(
    [
      NodePath.join(base, "project", "apps", "web", ".next"),
      NodePath.join(base, "project", "apps", "web", "node_modules"),
      NodePath.join(base, "project", "node_modules"),
    ].toSorted(),
  );
});

it("refuses the home folder as a root", async () => {
  expect(await findDependencyFolders([NodeOS.homedir()])).toEqual([]);
});

it("refuses a linked home folder by its real path", async () => {
  await mkdir("real-home", "project", "node_modules");
  const link = NodePath.join(base, "home-link");
  await NodeFSP.symlink(NodePath.join(base, "real-home"), link);
  vi.stubEnv("HOME", link);
  try {
    expect(await findDependencyFolders([NodePath.join(base, "real-home")])).toEqual([]);
    expect(await findDependencyFolders([base])).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("deletes the folders and leaves the project", async () => {
  await mkdir("project", "node_modules", "dep");
  await NodeFSP.writeFile(NodePath.join(base, "project", "node_modules", "dep", "index.js"), "x");
  await NodeFSP.writeFile(NodePath.join(base, "project", "package.json"), "{}");

  const result = await deleteDependencyFolders([NodePath.join(base, "project", "node_modules")]);

  expect(result).toMatchObject({ removed: 1, failed: 0 });
  expect(await NodeFSP.readdir(NodePath.join(base, "project"))).toEqual(["package.json"]);
});
