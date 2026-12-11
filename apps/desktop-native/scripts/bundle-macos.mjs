#!/usr/bin/env node
// Adapted from jasonkneen/n3code (MIT) — see ../LICENSE-NOTICE.md.
// Produces dist/p0code-native.app (shell only by default; NOT comparable to
// the Electron .app unless server/web/node payloads are bundled, see below).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const desktopDir = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(new URL(import.meta.url))),
  "..",
);
const desktopPkg = JSON.parse(
  NodeFS.readFileSync(NodePath.resolve(desktopDir, "package.json"), "utf8"),
);
const appVersion =
  typeof desktopPkg.version === "string" && desktopPkg.version.trim().length > 0
    ? desktopPkg.version.trim()
    : "0.0.1-experimental.1";
const repoRoot = NodePath.resolve(desktopDir, "../..");
const distDir = NodePath.resolve(desktopDir, "dist");
const binPath = NodePath.resolve(distDir, "p0code-native");
const appDir = NodePath.resolve(distDir, "p0code-native.app");
const macosDir = NodePath.resolve(appDir, "Contents/MacOS");
const resDir = NodePath.resolve(appDir, "Contents/Resources");
const resServerDir = NodePath.resolve(resDir, "server");
const resClientDir = NodePath.resolve(resServerDir, "client");

if (!NodeFS.existsSync(binPath)) {
  throw new Error(`Missing ${binPath} — run build-macos.mjs first`);
}

NodeFS.rmSync(appDir, { recursive: true, force: true });
NodeFS.mkdirSync(macosDir, { recursive: true });
NodeFS.mkdirSync(resServerDir, { recursive: true });
NodeFS.copyFileSync(binPath, NodePath.resolve(macosDir, "p0code-native"));

const copyTree = (src, dest) => {
  if (!NodeFS.existsSync(src)) return false;
  NodeFS.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (srcPath) => !srcPath.endsWith(".map"),
  });
  return true;
};

// Optional payloads: copied only when P0_NATIVE_BUNDLE_SERVER_WEB=1.
// NOTE: a plain dist copy is NOT self-contained (the server resolves native
// node_modules from the repo), so by default we ship shell-only and resolve
// the server via runtime-paths.json — exactly like the dev fallback.
const bundlePayload = process.env.P0_NATIVE_BUNDLE_SERVER_WEB === "1";
const serverDistDir = NodePath.resolve(repoRoot, "apps/server/dist");
const bundledServer = bundlePayload && copyTree(serverDistDir, resServerDir);
const bundledWeb =
  bundlePayload && copyTree(NodePath.resolve(repoRoot, "apps/web/dist"), resClientDir);

// Optional Node runtime: copy the resolved node binary so the bundled server
// can run without a system install. Off by default (P0_NATIVE_BUNDLE_NODE=1).
let bundledNode = false;
if (process.env.P0_NATIVE_BUNDLE_NODE === "1") {
  const nodeBin = process.env.P0_NATIVE_NODE || process.execPath;
  if (NodeFS.existsSync(nodeBin)) {
    NodeFS.copyFileSync(nodeBin, NodePath.resolve(resDir, "node"));
    NodeFS.chmodSync(NodePath.resolve(resDir, "node"), 0o755);
    bundledNode = true;
  }
}

// Record repo root + node path hints for the dev fallback (no bundled payload).
NodeFS.writeFileSync(
  NodePath.resolve(resDir, "runtime-paths.json"),
  JSON.stringify(
    {
      repoRoot,
      nodePath: process.execPath,
      serverEntry: NodePath.resolve(repoRoot, "apps/server/dist/bin.mjs"),
      bundledServer,
      bundledWeb,
      bundledNode,
    },
    null,
    2,
  ),
  "utf8",
);

// Icon: reuse the p0code/T3 black web icon if present.
const srcIcon = NodePath.resolve(repoRoot, "assets/prod/t3-black-web-icon-512x512.png");
let hasIcon = false;
if (NodeFS.existsSync(srcIcon)) {
  const iconset = NodePath.join(NodeOS.tmpdir(), `p0code-native-icon-${process.pid}.iconset`);
  NodeFS.rmSync(iconset, { recursive: true, force: true });
  NodeFS.mkdirSync(iconset, { recursive: true });
  const sizes = [
    [16, "icon_16x16.png"],
    [32, "icon_16x16@2x.png"],
    [32, "icon_32x32.png"],
    [64, "icon_64x64.png"],
    [128, "icon_128x128.png"],
    [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"],
    [512, "icon_256x256@2x.png"],
    [512, "icon_512x512.png"],
  ];
  try {
    for (const [px, name] of sizes) {
      NodeChildProcess.execFileSync(
        "sips",
        ["-z", String(px), String(px), srcIcon, "--out", NodePath.join(iconset, name)],
        { stdio: "ignore" },
      );
    }
    NodeChildProcess.execFileSync(
      "iconutil",
      ["-c", "icns", iconset, "-o", NodePath.resolve(resDir, "AppIcon.icns")],
      { stdio: "ignore" },
    );
    hasIcon = true;
  } catch {
    hasIcon = false;
  } finally {
    NodeFS.rmSync(iconset, { recursive: true, force: true });
  }
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>p0code Native (Experimental)</string>
  <key>CFBundleExecutable</key><string>p0code-native</string>
  <key>CFBundleIdentifier</key><string>com.p0code.desktop-native</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>p0code Native</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${appVersion}</string>
  <key>CFBundleVersion</key><string>${appVersion}</string>
  ${hasIcon ? "<key>CFBundleIconFile</key><string>AppIcon</string>" : ""}
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>p0code Native uses your microphone only if you use voice dictation in p0code.</string>
  <key>NSCameraUsageDescription</key>
  <string>p0code Native uses your camera only if a preview page requests it.</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>com.p0code.desktop-native.callbacks</string>
      <key>CFBundleURLSchemes</key>
      <array><string>p0code</string></array>
    </dict>
  </array>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
`;

NodeFS.writeFileSync(NodePath.resolve(appDir, "Contents/Info.plist"), plist, "utf8");

const signables = [NodePath.resolve(resDir, "node")].filter((p) => NodeFS.existsSync(p));
for (const nested of signables) {
  NodeChildProcess.execFileSync("codesign", ["--force", "--sign", "-", nested], {
    stdio: "inherit",
  });
}
NodeChildProcess.execFileSync("codesign", ["--force", "--deep", "--sign", "-", appDir], {
  stdio: "inherit",
});
console.log(
  `[desktop-native:bundle-macos] created and signed ${appDir} ` +
    `(bundledServer=${bundledServer} bundledWeb=${bundledWeb} bundledNode=${bundledNode})`,
);
