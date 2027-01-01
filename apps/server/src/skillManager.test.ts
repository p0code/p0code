// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as Tar from "tar";
import { test, expect, vi } from "vite-plus/test";
import { runSkillManager } from "./skillManager.ts";

async function fixture() {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0skills-"));
  const source = NodePath.join(home, "source");
  const write = async (name: string, text: string, dir = source) => {
    const dest = NodePath.join(dir, name);
    await NodeFSP.mkdir(dest, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(dest, "SKILL.md"),
      "---\nname: " + name + "\ndescription: hello\n---\n" + text,
    );
  };
  const run = (input: Parameters<typeof runSkillManager>[1]) =>
    runSkillManager(NodePath.join(home, "state"), input, home);
  return {
    home,
    source,
    write,
    run,
    clean: () => NodeFSP.rm(home, { recursive: true, force: true }),
  };
}
test("install, toggle for both providers and choose updates without enabling disabled skills", async ({
  onTestFinished,
}) => {
  const { home, source, write, run, clean } = await fixture();
  onTestFinished(clean);
  await write("alpha", "one");
  const selections = (await run({ action: "scan", source })).items;
  expect(selections[0]?.status).toBe("new");
  await run({ action: "install", source, selections });
  for (const parent of [".agents", ".claude"])
    expect(
      await NodeFSP.readFile(NodePath.join(home, parent, "skills/alpha/SKILL.md"), "utf8"),
    ).toContain("one");
  await run({ action: "disable", selections });
  expect((await run({ action: "list" })).items[0]?.enabled).toBe(false);
  await write("alpha", "two");
  await write("beta", "text");
  await expect(run({ action: "install", source, selections })).rejects.toThrow("Source changed");
  const changes = (await run({ action: "check" })).items;
  expect(changes.map((x) => x.status)).toEqual(["update", "new"]);
  const updated = await run({
    action: "install",
    source,
    selections: changes.filter((x) => x.status === "update"),
  });
  expect(updated.items).toHaveLength(1);
  expect(updated.items[0]?.enabled).toBe(false);
  await run({ action: "enable", selections: updated.items });
  expect(
    await NodeFSP.readFile(NodePath.join(home, ".agents/skills/alpha/SKILL.md"), "utf8"),
  ).toContain("two");
});
test("discovers scoped package skills and refuses to overwrite unmanaged names", async ({
  onTestFinished,
}) => {
  const { home, source, write, run, clean } = await fixture();
  onTestFinished(clean);
  await write("alpha", "one", NodePath.join(source, "node_modules/@example/ui/skills"));
  await write("alpha", "local", NodePath.join(home, ".claude/skills"));
  const intent = "intent:" + source;
  const selections = (await run({ action: "scan", source: intent })).items;
  expect(selections[0]?.status).toBe("conflict");
  expect(selections[0]?.packageName).toBe(NodePath.join("@example", "ui"));
  await expect(run({ action: "install", source: intent, selections })).rejects.toThrow("conflicts");
  expect(
    await NodeFSP.readFile(NodePath.join(home, ".claude/skills/alpha/SKILL.md"), "utf8"),
  ).toContain("local");
});

test("checks the GitHub archive again and installs just the selected skill", async ({
  onTestFinished,
}) => {
  const { home, write, run, clean } = await fixture();
  onTestFinished(clean);
  await write("one", "a");
  await write("two", "b");
  const file = NodePath.join(home, "repo.tar.gz");
  await Tar.c({ cwd: home, file, gzip: true }, ["source"]);
  const bytes = await NodeFSP.readFile(file);
  const download = vi.fn(() => Promise.resolve(new Response(new Uint8Array(bytes))));
  vi.stubGlobal("fetch", download);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const source = "https://github.com/example/repo.git";
  const { items } = await run({ action: "scan", source });
  expect(items.map((x) => x.name)).toEqual(["one", "two"]);
  const result = await run({ action: "install", source, selections: items.slice(1) });
  expect(result.items.map((x) => x.name)).toEqual(["two"]);
  expect(download).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenCalledWith(
    "https://codeload.github.com/example/repo/tar.gz/HEAD",
    expect.objectContaining({ redirect: "error" }),
  );
});

test("counts skipped files toward the expanded size limit of a repository", async ({
  onTestFinished,
}) => {
  const { run, clean } = await fixture();
  onTestFinished(clean);
  const size = 129 * 1024 * 1024;
  const header = Buffer.alloc(512);
  new Tar.Header({ path: "repo/skipped\\file", mode: 0o644, size, type: "File" }).encode(header);
  // Gzip members concatenate, so one compressed MiB stands in for the whole file.
  const mebibyte = NodeZlib.gzipSync(Buffer.alloc(1024 * 1024));
  const archive = Buffer.concat([
    NodeZlib.gzipSync(header),
    ...Array<Buffer>(129).fill(mebibyte),
    NodeZlib.gzipSync(Buffer.alloc(1024)),
  ]);
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(new Uint8Array(archive))));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await expect(run({ action: "scan", source: "example/repo" })).rejects.toThrow(
    "Repository too large",
  );
});
