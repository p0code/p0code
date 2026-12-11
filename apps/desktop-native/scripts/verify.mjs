#!/usr/bin/env node
// Adapted from jasonkneen/n3code (MIT) — see ../LICENSE-NOTICE.md.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const repoRoot = NodePath.resolve(desktopDir, "../..");
const desktopBin = NodePath.resolve(desktopDir, "dist/p0code-native");
const appDir = NodePath.resolve(desktopDir, "dist/p0code-native.app");
const serverEntry = NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs");

NodeTest.test("desktop-native: bridge injected, no runtime deps besides scriptc devDep", () => {
  const pkg = JSON.parse(NodeFS.readFileSync(NodePath.resolve(desktopDir, "package.json"), "utf8"));
  NodeAssert.equal(pkg.dependencies, undefined);
  NodeAssert.equal(pkg.devDependencies?.scriptc !== undefined, true);
  const main = NodeFS.readFileSync(NodePath.resolve(desktopDir, "macos/main.m"), "utf8");
  NodeAssert.match(main, /window\.desktopBridge/);
  NodeAssert.match(main, /--bootstrap-fd/);
  NodeAssert.doesNotMatch(main, /\.p0code(userdata)?["/]/);
});

NodeTest.test("desktop-native: scriptc core compiles 100% statically (--node-islands=off)", () => {
  const out = NodeChildProcess.execFileSync(
    "scriptc",
    ["coverage", NodePath.resolve(desktopDir, "core/src/index.ts"), "--node-islands=off"],
    { encoding: "utf8", cwd: desktopDir },
  );
  NodeAssert.match(out, /fully static/);
});

NodeTest.test(
  "desktop-native: compiled binary passes --self-test (core ABI + poison-proof + bootstrap)",
  { skip: !NodeFS.existsSync(desktopBin) },
  () => {
    const out = NodeChildProcess.execFileSync(desktopBin, ["--self-test"], {
      encoding: "utf8",
    }).trim();
    const report = JSON.parse(out);
    NodeAssert.equal(report.ok, true);
    NodeAssert.equal(report.dispatchOk, true);
    NodeAssert.equal(report.poisonSafe, true);
    NodeAssert.equal(report.bootstrapOk, true);
    NodeAssert.equal(report.urlNormOk, true);
  },
);

NodeTest.test(
  "desktop-native: signed p0code-native.app passes strict codesign",
  { skip: !NodeFS.existsSync(appDir) },
  () => {
    NodeChildProcess.execFileSync("codesign", ["-v", "--deep", "--strict", appDir], {
      stdio: "pipe",
    });
  },
);

NodeTest.test(
  "desktop-native -> real apps/server: bootstrap envelope authenticates against untouched server",
  { skip: !NodeFS.existsSync(serverEntry) },
  async () => {
    const tempHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p0native-verify-"));
    const port = 4487;
    const token = NodeCrypto.randomBytes(32).toString("hex");
    const bootstrap = JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port,
      t3Home: tempHome,
      host: "127.0.0.1",
      desktopBootstrapToken: token,
      shellEnvironmentPrepared: true,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    });
    const child = NodeChildProcess.spawn(process.execPath, [serverEntry, "--bootstrap-fd", "0"], {
      cwd: repoRoot,
      env: { ...process.env, P0CODE_HOME: tempHome },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.write(bootstrap + "\n");
    child.stdin.end();
    try {
      let ready = false;
      for (let i = 0; i < 120 && !ready; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
          ready = r.ok;
        } catch {
          // not listening yet
        }
        if (!ready) await new Promise((r) => setTimeout(r, 250));
      }
      NodeAssert.equal(ready, true, "real apps/server did not become ready via --bootstrap-fd 0");
      const authRes = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body:
          "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange" +
          `&subject_token=${token}` +
          "&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap" +
          "&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token",
      });
      NodeAssert.equal(authRes.status, 200);
      const authJson = await authRes.json();
      NodeAssert.equal(typeof authJson.access_token, "string");
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      NodeFS.rmSync(tempHome, { recursive: true, force: true });
    }
  },
);
