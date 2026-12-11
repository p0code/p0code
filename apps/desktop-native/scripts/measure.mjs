#!/usr/bin/env node
// Measure honestly: .app size + RSS of the native shell process tree
// (shell + WebContent/GPU helpers + spawned node server), and — read-only —
// the size of the installed Electron app and its current RSS if running.
// Never kills or restarts the installed Electron app.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const appDir = NodePath.resolve(desktopDir, "dist/p0code-native.app");
const electronApp = "/Applications/p0code.app";

const sh = (cmd, args) => NodeChildProcess.execFileSync(cmd, args, { encoding: "utf8" }).trim();

function appSize(dir) {
  if (!NodeFS.existsSync(dir)) return null;
  const bytes = Number(sh("du", ["-sk", dir]).split(/\s+/)[0]) * 1024;
  return { path: dir, bytes, mib: +(bytes / 1024 / 1024).toFixed(1) };
}

function webkitXpcPids() {
  const out = sh("ps", ["-axo", "pid=,command="]);
  return out
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
    .filter(Boolean)
    .filter((m) => m[2].includes("com.apple.WebKit."))
    .map((m) => Number(m[1]));
}

function rssOfPids(pids) {
  if (pids.length === 0) return [];
  const out = sh("ps", ["-o", "pid=,rss=,command=", "-p", pids.join(",")]);
  return out
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({
      pid: Number(m[1]),
      rssMiB: +(Number(m[2]) / 1024).toFixed(1),
      kind: m[3].includes("WebContent")
        ? "WebContent"
        : m[3].includes("GPU")
          ? "GPU"
          : "Networking",
      command: m[3].slice(0, 120),
    }));
}

function processTreeRss(rootPid, matchSubstring) {
  const out = sh("ps", ["-axo", "pid=,ppid=,rss=,command="]);
  const rows = out
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), command: m[4] }));
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const included = new Map();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (included.has(pid)) continue;
    const row = byPid.get(pid);
    if (!row) continue;
    included.set(pid, row);
    for (const child of rows) if (child.ppid === pid) queue.push(child.pid);
  }
  for (const row of rows) {
    if (matchSubstring && row.command.includes(matchSubstring)) included.set(row.pid, row);
  }
  return [...included.values()].map((r) => ({
    pid: r.pid,
    ppid: r.ppid,
    rssMiB: +(r.rssKb / 1024).toFixed(1),
    kind: r.command.includes("WebContent")
      ? "WebContent"
      : r.command.includes("GPU")
        ? "GPU"
        : r.command.includes("node")
          ? "node-server?"
          : "app",
    command: r.command.slice(0, 160),
  }));
}

const total = (rows) => +rows.reduce((sum, r) => sum + r.rssMiB, 0).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const report = {
    measuredAt: new Date().toISOString(),
    nativeApp: appSize(appDir),
    electronApp: appSize(electronApp),
    note:
      "Native .app size includes only what bundle-macos.mjs put in it (see dist runtime-paths.json). " +
      "RSS rows sum per-process RSS (shared pages counted per process, like Activity Manager).",
  };

  // Read-only snapshot of installed Electron if it happens to be running.
  try {
    const psOut = sh("ps", ["-axo", "pid=,command="]);
    const electronMain = psOut
      .split("\n")
      .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
      .filter(Boolean)
      .find((m) => m[2].startsWith(`${electronApp}/Contents/MacOS/`));
    if (electronMain) {
      const rows = processTreeRss(Number(electronMain[1]), electronApp);
      report.electronRunningRss = { totalMiB: total(rows), processes: rows };
    } else {
      report.electronRunningRss = null;
    }
  } catch {
    report.electronRunningRss = null;
  }

  const appBin = NodePath.resolve(appDir, "Contents/MacOS/p0code-native");
  if (!NodeFS.existsSync(appBin)) {
    console.log(JSON.stringify(report, null, 2));
    console.log("\n[native] .app not built — skipping launch measurement.");
    return;
  }

  const home = NodeFS.mkdtempSync(NodePath.join(repoRoot, "apps/desktop-native/.measure-home-"));
  const webkitBefore = new Set(webkitXpcPids());
  const child = NodeChildProcess.spawn(appBin, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      P0_NATIVE_HOME: home,
      P0_NATIVE_SERVER_ENTRY: NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs"),
      P0_NATIVE_NODE: process.execPath,
      P0_NATIVE_REPO_ROOT: repoRoot,
    },
    stdio: "ignore",
  });
  try {
    await sleep(12000);
    const rows = processTreeRss(child.pid, appDir);
    const webkitLaunch = rssOfPids(webkitXpcPids().filter((p) => !webkitBefore.has(p)));
    report.nativeLaunch = {
      totalMiB: +(total(rows) + total(webkitLaunch)).toFixed(1),
      processes: rows,
      webkitXpcNewSinceLaunch: webkitLaunch,
      afterMs: 12000,
    };
    await sleep(8000);
    const rows2 = processTreeRss(child.pid, appDir);
    const webkitIdle = rssOfPids(webkitXpcPids().filter((p) => !webkitBefore.has(p)));
    report.nativeAfterIdle = {
      totalMiB: +(total(rows2) + total(webkitIdle)).toFixed(1),
      processes: rows2,
      webkitXpcNewSinceLaunch: webkitIdle,
      afterMs: 20000,
    };
  } finally {
    child.kill("SIGTERM");
    await sleep(1500);
    try {
      child.kill("SIGKILL");
    } catch {}
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
}

await main();
