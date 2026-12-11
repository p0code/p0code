#!/usr/bin/env node
// Adapted from jasonkneen/n3code (MIT) — see ../LICENSE-NOTICE.md.
// Dev entry: build (if needed) then launch the bundled .app against THIS
// checkout's server build, with its own throwaway home + port. Never touches
// ~/.p0code or the installed Electron app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const serverEntry = NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs");
const appBin = NodePath.resolve(desktopDir, "dist/p0code-native.app/Contents/MacOS/p0code-native");

const run = (script) =>
  NodeChildProcess.execFileSync(
    process.execPath,
    [NodePath.resolve(desktopDir, "scripts", script)],
    {
      cwd: desktopDir,
      stdio: "inherit",
    },
  );

if (!NodeFS.existsSync(serverEntry)) {
  console.log("[desktop-native:dev] apps/server/dist missing — building server (p0)…");
  NodeChildProcess.execFileSync("vp", ["run", "--filter", "p0", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}
if (!NodeFS.existsSync(appBin)) {
  run("build-core.mjs");
  run("build-macos.mjs");
  run("bundle-macos.mjs");
}

const child = NodeChildProcess.spawn(appBin, [], {
  cwd: repoRoot,
  env: {
    ...process.env,
    P0_NATIVE_NODE: process.env.P0_NATIVE_NODE || process.execPath,
    P0_NATIVE_SERVER_ENTRY: serverEntry,
    P0_NATIVE_REPO_ROOT: repoRoot,
  },
  stdio: "inherit",
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
