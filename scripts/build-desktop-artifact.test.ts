// @effect-diagnostics nodeBuiltinImport:off - Tests use Node's glob matcher to verify electron-builder exclusions.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { createPackageWithOptions, extractFile } from "@electron/asar";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fromYaml } from "@t3tools/shared/schemaYaml";

import {
  buildDesktopBundles,
  BundleNotSelfContainedError,
  PackagedEmbeddedServerMissingError,
  BuildCommandFailedError,
  readWorkspaceConfig,
  createBuildConfig,
  DESKTOP_FILE_EXCLUSIONS,
  packWindowsServerAsar,
  renderMacPasskeyEntitlements,
  resolveMacFileExclusions,
  resolveMacWebAuthnEntitlements,
  resolveMacPasskeySigningConfiguration,
  resolveMergedStageDependencies,
  stageWslRuntimeArchive,
  validateLinuxPackagedPayload,
  LINUX_REQUIRED_RESOURCE_EXECUTABLES,
  validateMacPackagedPayload,
  validateWindowsPackagedPayload,
  verifyPackagedBundleIsSelfContained,
  WindowsPackagedPayloadValidationError,
  stageCursorSdkPlatformPackages,
  WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT,
  WINDOWS_SERVER_ASAR_IGNORE_GLOBS,
  WINDOWS_SERVER_ASAR_RESOURCE,
  WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE,
  WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE,
  WSL_RUNTIME_ARCHIVE_HASH_NAME,
  WSL_RUNTIME_ARCHIVE_NAME,
  wslRuntimeArchiveStem,
  P0D_LAUNCHD_LABEL,
  P0D_SYSTEMD_UNIT_NAME,
  P0D_WINDOWS_TASK_NAME,
  backendArchiveFileName,
  buildBackendArtifact,
  renderLinuxBackendInstallScript,
  renderLinuxSystemdUnit,
  renderMacBackendInstallScript,
  renderMacLaunchdPlist,
  renderWindowsBackendInstallScript,
  resolveP0dDistCandidates,
  resolveP0dGoTargets,
} from "./build-desktop-artifact.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
} from "./update-release-package-versions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

// Keeps pnpm from auto-installing TypeScript, a types-only peer, into the app.

const makeLinuxCliArchiveFixture = Effect.fn("test.makeLinuxCliArchiveFixture")(function* (input: {
  readonly root: string;
  readonly stem: string;
  readonly extraMembers?: ReadonlyArray<string>;
  readonly omitMembers?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const contentRoot = path.join(input.root, "content");
  const members = [
    `${input.stem}/p0`,
    `${input.stem}/client/index.html`,
    `${input.stem}/node_modules/node-pty/package.json`,
    `${input.stem}/node_modules/node-pty/build/Release/pty.node`,
    ...(input.extraMembers ?? []),
  ].filter((member) => !(input.omitMembers ?? []).includes(member));
  for (const member of members) {
    const memberPath = path.join(contentRoot, member);
    yield* fs.makeDirectory(path.dirname(memberPath), { recursive: true });
    yield* fs.writeFileString(memberPath, member);
  }
  const archiveName = `${input.stem}.tar.gz`;
  const tar = yield* spawner.spawn(
    // GNU tar reads a drive letter in an absolute archive path as a remote host.
    ChildProcess.make("tar", ["-czf", archiveName, "-C", contentRoot, "."], {
      cwd: input.root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  assert.equal(Number(yield* tar.exitCode), 0);
  return path.join(input.root, archiveName);
});

function mockProcess(exitCode: number, stdout = "") {
  const encodedStdout = new TextEncoder().encode(stdout);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(encodedStdout) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const WINDOWS_PAYLOAD_FIXTURE_VERSION = "1.2.3";

const makeWindowsPayloadFixture = Effect.fn("test.makeWindowsPayloadFixture")(function* (input: {
  readonly copyUnpackedNatives: boolean;
  readonly serverEntrySource?: string;
  readonly wslRuntime?: "valid" | "loose-server-tree" | "missing-pty" | "bad-digest";
  readonly targetArch?: "x64" | "arm64";
  readonly ptyPrebuildArch?: "x64" | "arm64";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({
    prefix: "t3-windows-payload-test-",
  });
  const sourceDir = path.join(tempDir, "server-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
  yield* fs.writeFileString(serverEntryPath, input.serverEntrySource ?? "console.log('server');\n");
  yield* fs.writeFileString(nativePath, "MZ native-binary");

  const generatedAsarPath = path.join(tempDir, WINDOWS_SERVER_ASAR_RESOURCE);
  yield* packWindowsServerAsar({ sourceDir, asarPath: generatedAsarPath, arch: "x64" });

  const stageDistDir = path.join(tempDir, "dist");
  const packagedAppDir = path.join(stageDistDir, "win-unpacked");
  const resourcesDir = path.join(packagedAppDir, "resources");
  yield* fs.makeDirectory(path.join(resourcesDir, "resource-monitor"), { recursive: true });
  yield* fs.copyFile(generatedAsarPath, path.join(resourcesDir, WINDOWS_SERVER_ASAR_RESOURCE));
  if (input.copyUnpackedNatives) {
    yield* fs.copy(
      `${generatedAsarPath}.unpacked`,
      path.join(resourcesDir, `${WINDOWS_SERVER_ASAR_RESOURCE}.unpacked`),
    );
  }
  yield* fs.writeFileString(
    path.join(resourcesDir, "resource-monitor/t3-resource-monitor.exe"),
    "monitor",
  );
  yield* fs.makeDirectory(path.join(resourcesDir, "p0d"), { recursive: true });
  yield* fs.writeFileString(path.join(resourcesDir, "p0d/p0d.exe"), "p0d");
  const appExecutableName = "t3code.exe";
  yield* fs.writeFileString(path.join(packagedAppDir, appExecutableName), "electron");
  yield* fs.writeFileString(path.join(packagedAppDir, "chrome_crashpad_handler.exe"), "crashpad");

  if (input.wslRuntime !== undefined) {
    const stem = wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, input.targetArch ?? "x64");
    const sourceArchivePath =
      input.wslRuntime === "loose-server-tree"
        ? yield* makeLinuxCliArchiveFixture({
            root: path.join(tempDir, "wsl-runtime"),
            stem: "apps",
            omitMembers: ["apps/t3", "apps/client/index.html"],
            extraMembers: ["apps/server/dist/bin.mjs", "node_modules/node-pty/package.json"],
          })
        : yield* makeLinuxCliArchiveFixture({
            root: path.join(tempDir, "wsl-runtime"),
            stem,
            ...(input.wslRuntime === "missing-pty" || input.ptyPrebuildArch !== undefined
              ? { omitMembers: [`${stem}/node_modules/node-pty/build/Release/pty.node`] }
              : {}),
            ...(input.ptyPrebuildArch !== undefined
              ? {
                  extraMembers: [
                    `${stem}/node_modules/node-pty/prebuilds/linux-${input.ptyPrebuildArch}/pty.node`,
                  ],
                }
              : {}),
          });
    const archivePath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_NAME);
    const hashPath = path.join(resourcesDir, WSL_RUNTIME_ARCHIVE_HASH_NAME);
    yield* stageWslRuntimeArchive({ sourceArchivePath, archivePath, hashPath });
    if (input.wslRuntime === "bad-digest") {
      yield* fs.writeFileString(hashPath, `${"0".repeat(64)}\n`);
    }
  }

  return {
    stageDistDir,
    packagedAppDir,
    sourceDir,
    generatedAsarPath,
    appExecutableName,
  } as const;
});

const makePackagedAppFixture = Effect.fn("test.makePackagedAppFixture")(function* (input: {
  readonly serverEntrySource?: string;
  readonly omitServerEntry?: boolean;
  readonly resourcesPath?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
  const sourceDir = path.join(tempDir, "app-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  if (!input.omitServerEntry) {
    yield* fs.writeFileString(
      serverEntryPath,
      input.serverEntrySource ?? "console.log('server');\n",
    );
  }
  yield* fs.writeFileString(path.join(sourceDir, "package.json"), "{}");

  const stageDistDir = path.join(tempDir, "dist");
  const resourcesDir = path.join(
    stageDistDir,
    input.resourcesPath ?? "mac-arm64/T3 Code.app/Contents/Resources",
  );
  yield* fs.makeDirectory(resourcesDir, { recursive: true });
  yield* Effect.promise(() =>
    createPackageWithOptions(sourceDir, path.join(resourcesDir, "app.asar"), {}),
  );
  const linuxArch = input.resourcesPath?.match(/^linux-(?:(arm64)-)?unpacked\//);
  if (linuxArch) {
    for (const helper of LINUX_REQUIRED_RESOURCE_EXECUTABLES) {
      const helperPath = path.join(resourcesDir, helper);
      yield* fs.makeDirectory(path.dirname(helperPath), { recursive: true });
      yield* fs.writeFile(
        helperPath,
        elfHeader(linuxArch[1] === "arm64" ? ELF_MACHINE_AARCH64 : ELF_MACHINE_X86_64),
      );
    }
  }
  return { stageDistDir } as const;
});

const elfHeader = (machine: number) => {
  const header = new Uint8Array(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header[16] = 3;
  header[18] = machine & 0xff;
  header[19] = machine >> 8;
  return header;
};
const ELF_MACHINE_AARCH64 = 0xb7;
const ELF_MACHINE_X86_64 = 0x3e;

const makeLinuxPackagedAppFixture = Effect.fn("test.makeLinuxPackagedAppFixture")(
  function* (input: { readonly nativeElfMachine: number }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linux-payload-test-" });
    const sourceDir = path.join(tempDir, "app-source");
    const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
    yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
    yield* fs.writeFileString(serverEntryPath, "console.log('server');\n");
    const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
    yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
    yield* fs.writeFile(nativePath, elfHeader(input.nativeElfMachine));

    // x64 is electron-builder's default Linux arch, staged as plain linux-unpacked.
    const stageDistDir = path.join(tempDir, "dist");
    const resourcesDir = path.join(stageDistDir, "linux-unpacked/resources");
    yield* fs.makeDirectory(resourcesDir, { recursive: true });
    const asarPath = path.join(resourcesDir, "app.asar");
    yield* Effect.promise(() =>
      createPackageWithOptions(sourceDir, asarPath, { unpack: "*.node" }),
    );
    return { stageDistDir } as const;
  },
);

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect(
    "builds web, server and desktop with the resolved version, restores changed manifests and preserves edits to matching ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-build-version-" });
        const packageJson = `{
          "name": "desktop-version-fixture",
          "version": "0.0.42",
          "scripts": { "build:desktop": "node build.cjs" }
        }`;
        yield* fs.writeFileString(path.join(root, "package.json"), packageJson);
        const version = "0.0.43-nightly.20260920.2018";
        const matchingPath = "packages/contracts/package.json";
        const originals = releasePackageFiles.map((relativePath, index) => ({
          relativePath,
          contents: `{ "version": "${relativePath === matchingPath ? version : `0.0.${index + 1}`}", "name": "${relativePath}" }\r\n`,
        }));
        const afterBuild = originals.map(({ relativePath, contents }) => ({
          relativePath,
          contents:
            relativePath === matchingPath
              ? `${JSON.stringify({ version, name: matchingPath, description: "edited during compilation" })}\n`
              : contents,
        }));
        for (const { relativePath, contents } of originals) {
          const filePath = path.join(root, relativePath);
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, contents);
        }
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          `require("node:fs").writeFileSync("version.txt", [
            process.env.APP_VERSION,
            require("./apps/web/package.json").version,
            require("./apps/server/package.json").version,
            require("./apps/desktop/package.json").version
          ].join("\\n"));
          const manifest = require("./${matchingPath}");
          manifest.description = "edited during compilation";
          require("node:fs").writeFileSync("${matchingPath}", JSON.stringify(manifest) + "\\n");`,
        );
        yield* buildDesktopBundles(root, version, false);
        assert.equal(
          yield* fs.readFileString(path.join(root, "version.txt")),
          [version, version, version, version].join("\n"),
        );
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
        yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(1);");
        const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(failure, BuildCommandFailedError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        const invalidPath = releasePackageFiles[releasePackageFiles.length - 1]!;
        yield* fs.writeFileString(path.join(root, invalidPath), "invalid manifest");
        // A successful child would leave a marker if partial alignment accidentally starts it.
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          'require("node:fs").writeFileSync("unexpected-build.txt", "started");',
        );
        const alignmentFailure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(alignmentFailure, ReleasePackageManifestError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(
            yield* fs.readFileString(path.join(root, relativePath)),
            relativePath === invalidPath ? "invalid manifest" : contents,
          );
        }
        assert.isFalse(yield* fs.exists(path.join(root, "unexpected-build.txt")));
        assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
      }),
  );

  it.effect("omits update feeds for pull request preview builds", () =>
    Effect.gen(function* () {
      const preview = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33-pr.8182.1",
        false,
        false,
        undefined,
        undefined,
      );
      const release = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      const previewChannel = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.41-preview.20260912.1589",
        false,
        false,
        undefined,
        undefined,
      );

      assert.isNull(preview.publish);
      assert.isNull(previewChannel.publish);
      assert.deepStrictEqual(release.publish, [
        {
          provider: "github",
          owner: "pingdotgg",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  it.effect("packages every platform with Node inspector flags off and run-as-Node left on", () =>
    Effect.gen(function* () {
      const fuses = (platform: "mac" | "linux" | "win", target: string, signed: boolean) =>
        createBuildConfig(platform, target, "0.0.33", signed, false, undefined, undefined).pipe(
          Effect.map((config) => config.electronFuses),
        );

      // The desktop app starts its server and the `t3` shim by running its own binary as Node.
      assert.deepEqual(yield* fuses("linux", "AppImage", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      assert.deepEqual(yield* fuses("win", "nsis", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      // Nothing signs an unsigned macOS build after the flip, so the flip re-signs it ad hoc.
      assert.deepEqual(yield* fuses("mac", "dmg", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: true,
      });
      assert.deepEqual(yield* fuses("mac", "dmg", true), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
    }),
  );

  it.effect("names updatable AppImages without a version and apart per channel", () =>
    Effect.gen(function* () {
      const appImageName = (version: string) =>
        createBuildConfig("linux", "AppImage", version, false, false, undefined, undefined).pipe(
          Effect.map((config) => (config.appImage as { artifactName: string }).artifactName),
        );

      const stable = yield* appImageName("0.0.37");
      const nightly = yield* appImageName("0.0.38-nightly.20261026.3740");

      assert.notInclude(stable, "${version}");
      assert.notInclude(nightly, "${version}");
      assert.notEqual(stable, nightly);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  it.effect("declares Calendar and Apple Events access for hosted commands in macOS builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = path.join(import.meta.dirname, "..");
      const expectedInheritPath = path.join(
        repoRoot,
        "apps/desktop/resources/entitlements.mac.inherit.plist",
      );
      const inheritPlist = yield* fs.readFileString(expectedInheritPath);
      for (const entitlement of [
        "com.apple.security.cs.allow-jit",
        "com.apple.security.cs.allow-unsigned-executable-memory",
        "com.apple.security.cs.disable-library-validation",
        "com.apple.security.automation.apple-events",
        "com.apple.security.device.camera",
        "com.apple.security.device.audio-input",
      ]) {
        assert.match(
          inheritPlist,
          new RegExp(`<key>${entitlement.replaceAll(".", "\\.")}</key>\\s*<true/>`, "u"),
        );
      }
      assert.notInclude(inheritPlist, "com.apple.application-identifier");
      assert.notInclude(inheritPlist, "com.apple.developer.associated-domains");

      for (const version of ["0.1.0", "0.1.1-nightly.20261019.1"]) {
        for (const signed of [false, true]) {
          const config = yield* createBuildConfig(
            "mac",
            "dmg",
            version,
            signed,
            false,
            undefined,
            undefined,
          );
          assert.equal(config.afterPack, path.join(repoRoot, "scripts/mac-after-pack.ts"));
          const mac = config.mac as {
            extendInfo: Record<string, unknown>;
            entitlements: string;
            entitlementsInherit: string;
          };
          assert.equal(mac.entitlements, expectedInheritPath);
          assert.equal(mac.entitlementsInherit, expectedInheritPath);
          for (const key of [
            "NSCalendarsUsageDescription",
            "NSCalendarsFullAccessUsageDescription",
            "NSCalendarsWriteOnlyAccessUsageDescription",
            "NSAppleEventsUsageDescription",
            "NSCameraUsageDescription",
            "NSMicrophoneUsageDescription",
          ]) {
            assert.isString(mac.extendInfo[key], `${version}, signed=${signed}: ${key}`);
            assert.isNotEmpty(mac.extendInfo[key]);
          }
        }
      }

      const passkeyConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.0",
        true,
        false,
        undefined,
        {
          entitlementsPath: "/tmp/passkey.entitlements.plist",
          provisioningProfilePath: "/tmp/t3code.provisionprofile",
        },
      );
      const passkeyMac = passkeyConfig.mac as {
        entitlements: string;
        entitlementsInherit: string;
        provisioningProfile: string;
      };
      assert.equal(passkeyMac.entitlements, "/tmp/passkey.entitlements.plist");
      assert.equal(passkeyMac.entitlementsInherit, expectedInheritPath);
      assert.equal(passkeyMac.provisioningProfile, "/tmp/t3code.provisionprofile");
    }),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a
  // tarball changes. pnpm ignores them, but the release build decode rejects them.
  it.effect("decodes the repo allowBuilds and every file: tarball it names exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { allowBuilds = {} } = yield* readWorkspaceConfig();
      const repoRoot = path.join(import.meta.dirname, "..");
      for (const key of Object.keys(allowBuilds)) {
        const tarball = key.split("@file:")[1]?.replace(/\(patch_hash=[a-f0-9]+\)$/, "");
        if (tarball === undefined) continue;
        assert.isTrue(
          yield* fs.exists(path.join(repoRoot, tarball)),
          `allowBuilds names a missing tarball: ${key}`,
        );
      }
    }),
  );

  it("stages only the externals of both bundles in merged packages", () => {
    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "mac",
        serverDependencies: {
          "@cursor/sdk": "1.0.22",
          "@anthropic-ai/claude-agent-sdk": "^0.3.170",
          "@ff-labs/fff-node": "0.9.4",
          "@opencode-ai/sdk": "^1.3.15",
          "@pierre/diffs": "1.3.0",
          "node-pty": "1.1.0",
        },
        desktopDependencies: {
          "@napi-rs/keyring": "1.3.0",
          "playwright-core": "1.60.0",
        },
        arch: "arm64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@cursor/sdk": "1.0.22",
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@napi-rs/keyring": "1.3.0",
        "playwright-core": "1.60.0",
        "@ff-labs/fff-bin-darwin-arm64": "0.9.4",
      },
    );

    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "linux",
        serverDependencies: { "@ff-labs/fff-node": "0.9.4", "node-pty": "1.1.0", effect: "4.0.0" },
        desktopDependencies: { "@crowecawcaw/xa11y": "0.13.0" },
        arch: "x64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@crowecawcaw/xa11y": "0.13.0",
        "@ff-labs/fff-bin-linux-x64-gnu": "0.9.4",
      },
    );
  });

  it.effect("ships Cursor platform assets outside asar for spawning and native loading", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-helpers-" });
        const nodeModules = path.join(root, "node_modules");
        const destination = path.join(root, "resources/node_modules/@cursor");
        const cursorDirectory = symlinksSupported
          ? path.join(root, "store/@cursor")
          : path.join(nodeModules, "@cursor");
        yield* fs.makeDirectory(path.join(cursorDirectory, "sdk"), { recursive: true });
        if (symlinksSupported) {
          yield* fs.makeDirectory(path.join(nodeModules, "@cursor"), { recursive: true });
          yield* fs.symlink(
            path.join(cursorDirectory, "sdk"),
            path.join(nodeModules, "@cursor/sdk"),
          );
        }
        const helpers = [
          "sdk-darwin-arm64/bin/rg",
          "sdk-darwin-arm64/bin/cursorsandbox",
          "sdk-darwin-arm64/vendor/tree-sitter/index.js",
          "sdk-darwin-arm64/vendor/tree-sitter/binding.node",
          "sdk-darwin-arm64/vendor/tree-sitter-bash/binding.node",
          "sdk-darwin-arm64/package.json",
          "sdk-win32-x64/bin/rg.exe",
        ];
        for (const helper of helpers) {
          const source = path.join(cursorDirectory, helper);
          yield* fs.makeDirectory(path.dirname(source), { recursive: true });
          yield* fs.writeFileString(source, "fixture helper", { mode: 0o755 });
        }
        yield* stageCursorSdkPlatformPackages(nodeModules, destination);
        for (const helper of helpers) {
          assert.equal(yield* fs.readFileString(path.join(destination, helper)), "fixture helper");
          const packagedPath = `node_modules/@cursor/${helper}`;
          assert.isTrue(
            DESKTOP_FILE_EXCLUSIONS.some((glob) =>
              NodePath.matchesGlob(packagedPath, glob.slice(1)),
            ),
          );
          assert.isTrue(
            WINDOWS_SERVER_ASAR_IGNORE_GLOBS.some((glob) =>
              NodePath.matchesGlob(packagedPath, glob),
            ),
          );
        }
      }),
    ),
  );

  it("drops the other architecture's Darwin prebuilds from single-architecture Mac builds", () => {
    const excludes = (arch: "arm64" | "x64" | "universal", file: string) =>
      resolveMacFileExclusions(arch).some((glob) => NodePath.matchesGlob(file, glob.slice(1)));
    const x64 = [
      "node_modules/node-pty/prebuilds/darwin-x64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-x64/node.napi.node",
    ];
    const arm64 = [
      "node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-arm64/node.napi.armv8.node",
    ];

    for (const file of x64) {
      assert.isTrue(excludes("arm64", file), file);
      assert.isFalse(excludes("x64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
    for (const file of arm64) {
      assert.isTrue(excludes("x64", file), file);
      assert.isFalse(excludes("arm64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
  });

  it("drops runtime-dead package builds but keeps the CommonJS Cursor SDK", () => {
    const excludes = (file: string) =>
      DESKTOP_FILE_EXCLUSIONS.some((glob) => NodePath.matchesGlob(file, glob.slice(1)));
    for (const file of [
      "patches/@cursor__sdk@1.4.2.patch",
      "node_modules/@cursor/sdk/dist/esm/index.js",
      "node_modules/@cursor/sdk/dist/bundled/index.js",
      "node_modules/zod/src/index.ts",
      "apps/desktop/prod-resources/dmg/dmg-background-latest.png",
    ]) {
      assert.isTrue(excludes(file), file);
    }
    for (const file of [
      "node_modules/@cursor/sdk/package.json",
      "node_modules/@cursor/sdk/dist/cjs/index.js",
      "node_modules/zod/index.js",
      "apps/desktop/prod-resources/icon.png",
    ]) {
      assert.isFalse(excludes(file), file);
    }
  });

  it.effect("unpacks target Windows natives while excluding the other architecture", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-windows-architecture-test-",
        });
        const sourceDir = path.join(tempDir, "server");
        const nativeFiles = [
          "node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
          "node_modules/node-pty/prebuilds/win32-arm64/conpty/OpenConsole.exe",
          "node_modules/node-pty/third_party/conpty/1.0.0/win10-x64/OpenConsole.exe",
          "node_modules/node-pty/third_party/conpty/1.0.0/win10-arm64/OpenConsole.exe",
          "node_modules/node-pty/prebuilds/win32-x64/pty.node",
          "node_modules/node-pty/prebuilds/linux-x64/pty.node",
        ];

        for (const nativeFile of nativeFiles) {
          const nativePath = path.join(sourceDir, nativeFile);
          yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
          yield* fs.writeFileString(nativePath, nativeFile.includes("linux") ? "\x7fELF" : "MZ");
        }

        const asarPath = path.join(tempDir, "server.asar");
        yield* packWindowsServerAsar({ sourceDir, asarPath, arch: "x64" });
        const unpackedRoot = `${asarPath}.unpacked`;

        assert.isTrue(
          yield* fs.exists(
            path.join(
              unpackedRoot,
              "node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe",
            ),
          ),
        );
        assert.isTrue(
          yield* fs.exists(
            path.join(unpackedRoot, "node_modules/node-pty/prebuilds/win32-x64/pty.node"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(path.join(unpackedRoot, "node_modules/node-pty/prebuilds/linux-x64")),
        );
        assert.equal(
          extractFile(
            asarPath,
            path.join("node_modules", "node-pty", "prebuilds", "linux-x64", "pty.node"),
          ).toString(),
          "\x7fELF",
        );
        assert.isFalse(
          yield* fs.exists(path.join(unpackedRoot, "node_modules/node-pty/prebuilds/win32-arm64")),
        );
        assert.isFalse(
          yield* fs.exists(
            path.join(unpackedRoot, "node_modules/node-pty/third_party/conpty/1.0.0/win10-arm64"),
          ),
        );
      }),
    ),
  );

  // The fixture's t3code.exe is a text placeholder, not an executable. These
  // cases reach the native-load probe, so pin only that host-platform check to
  // Linux. Host-native paths and the real Windows tar/archive checks still run.
  it.effect("validates every ASAR-unpacked native in the packaged Windows payload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const result = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        });

        const secondAsarPath = path.join(path.dirname(fixture.generatedAsarPath), "second.asar");
        yield* packWindowsServerAsar({
          sourceDir: fixture.sourceDir,
          asarPath: secondAsarPath,
          arch: "x64",
        });
        const [firstAsar, secondAsar] = yield* Effect.all([
          fs.readFile(fixture.generatedAsarPath),
          fs.readFile(secondAsarPath),
        ]);

        assert.equal(result.packagedAppDir, fixture.packagedAppDir);
        assert.deepStrictEqual(result.unpackedFiles, ["node_modules/native/addon.node"]);
        assert.isBelow(result.fileCount, WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT);
        assert.deepStrictEqual(secondAsar, firstAsar);
      }),
    ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each(["x64"] as const)(
    "accepts an embedded archive with the Linux %s node-pty prebuild",
    (targetArch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWindowsPayloadFixture({
            copyUnpackedNatives: true,
            wslRuntime: "valid",
            targetArch,
            ptyPrebuildArch: targetArch,
          });
          const result = yield* validateWindowsPackagedPayload({
            stageDistDir: fixture.stageDistDir,
            appExecutableName: fixture.appExecutableName,
            targetArch,
            appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
            expectWslRuntime: true,
          });

          assert.equal(result.packagedAppDir, fixture.packagedAppDir);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each(["x64"] as const)(
    "rejects a node-pty prebuild for the wrong architecture in a Linux %s archive",
    (targetArch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWindowsPayloadFixture({
            copyUnpackedNatives: true,
            wslRuntime: "valid",
            targetArch,
            ptyPrebuildArch: targetArch === "x64" ? "arm64" : "x64",
          });
          const error = yield* validateWindowsPackagedPayload({
            stageDistDir: fixture.stageDistDir,
            appExecutableName: fixture.appExecutableName,
            targetArch,
            appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
            expectWslRuntime: true,
          }).pipe(Effect.flip);

          assert.instanceOf(error, WindowsPackagedPayloadValidationError);
          assert.equal(error.reason, "wsl-runtime-invalid");
        }),
      ),
  );

  it.effect("rejects a Windows package missing its expected WSL runtime", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-missing");
      }),
    ),
  );

  it.effect("rejects an embedded archive without the Linux node-pty binary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          wslRuntime: "missing-pty",
        });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          expectWslRuntime: true,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "wsl-runtime-invalid");
        assert.deepStrictEqual(error.missingFiles, [
          `${wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, "x64")}/node_modules/node-pty/build/Release/pty.node`,
          `${wslRuntimeArchiveStem(WINDOWS_PAYLOAD_FIXTURE_VERSION, "x64")}/node_modules/node-pty/prebuilds/linux-x64/pty.node`,
        ]);
      }),
    ),
  );

  it.effect("rejects a packaged sidecar whose ASAR-unpacked native is missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: false });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "unpacked-native-missing");
        assert.deepStrictEqual(error.missingFiles, [
          "server.asar.unpacked/node_modules/native/addon.node",
        ]);
      }),
    ),
  );

  it.effect("rejects a Windows payload that regresses above the file-count budget", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWindowsPayloadFixture({ copyUnpackedNatives: true });
        const error = yield* validateWindowsPackagedPayload({
          stageDistDir: fixture.stageDistDir,
          appExecutableName: fixture.appExecutableName,
          targetArch: "x64",
          appVersion: WINDOWS_PAYLOAD_FIXTURE_VERSION,
          fileLimit: 2,
        }).pipe(Effect.flip);

        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "file-limit-exceeded");
        assert.isAbove(error.fileCount ?? 0, 2);
      }),
    ),
  );

  it.effect("rejects a sidecar whose extracted server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fixture = yield* makeWindowsPayloadFixture({
          copyUnpackedNatives: true,
          serverEntrySource: 'import "t3code-deliberately-missing-package";\n',
        });
        const error = yield* verifyPackagedBundleIsSelfContained({
          asarPath: path.join(fixture.packagedAppDir, "resources", WINDOWS_SERVER_ASAR_RESOURCE),
          verbose: false,
        }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "t3code-deliberately-missing-package");
      }),
    ),
  );

  it.effect("rejects a Linux x64 app whose unpacked native is an aarch64 ELF", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeLinuxPackagedAppFixture({
          nativeElfMachine: ELF_MACHINE_AARCH64,
        });
        const exit = yield* validateLinuxPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit), "validation accepted an aarch64 native in the x64 app");
        if (Exit.isFailure(exit)) {
          assert.include(Cause.pretty(exit.cause), "node_modules/native/addon.node");
        }
      }),
    ),
  );

  it.effect("rejects a macOS app whose packaged server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: 'import "t3code-deliberately-missing-package";\n',
        });
        const error = yield* validateMacPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "t3code-deliberately-missing-package");
      }),
    ),
  );

  it.effect.each([
    ["macOS", "mac-arm64/T3 Code.app/Contents/Resources"],
    ["Linux", "linux-arm64-unpacked/resources"],
  ] as const)(
    "rejects a GUI-only %s app even when the runtime probe is disabled",
    ([platform, resourcesPath]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makePackagedAppFixture({ resourcesPath, omitServerEntry: true });
          const input = {
            stageDistDir: fixture.stageDistDir,
            verifyRuntime: false,
          };
          const error = yield* platform === "macOS"
            ? validateMacPackagedPayload(input).pipe(Effect.flip)
            : validateLinuxPackagedPayload(input).pipe(Effect.flip);
          assert.instanceOf(error, PackagedEmbeddedServerMissingError);
          assert.include(error.message, "Packaged app is missing the required embedded server");
          assert.include(error.message, "T3CODE_DESKTOP_BUNDLE_SERVER=true");
        }),
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true" } }),
          ),
        ),
      ),
  );

  it.effect.each([
    ["macOS", "mac-arm64/T3 Code.app/Contents/Resources"],
    ["Linux", "linux-arm64-unpacked/resources"],
  ] as const)("validates only the requested %s target architecture", ([platform, resourcesPath]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({ resourcesPath });
        const validate = Effect.fn(function* (
          input: Parameters<typeof validateMacPackagedPayload>[0],
        ) {
          if (platform === "macOS") yield* validateMacPackagedPayload(input);
          else yield* validateLinuxPackagedPayload(input);
        });
        yield* validate({
          stageDistDir: fixture.stageDistDir,
          arch: "arm64",
          verifyRuntime: false,
        });
        const error = yield* validate({
          stageDistDir: fixture.stageDistDir,
          arch: "x64",
          verifyRuntime: false,
        }).pipe(Effect.flip);
        assert.include(error.message, "Expected electron-builder");
      }),
    ),
  );

  it.effect.each([
    ["macOS", "x64", "mac/Test.app/Contents/Resources", "mac/Test.app/Contents/MacOS/Test"],
    [
      "macOS",
      "arm64",
      "mac-arm64/Test.app/Contents/Resources",
      "mac-arm64/Test.app/Contents/MacOS/Test",
    ],
    ["Linux", "x64", "linux-unpacked/resources", "linux-unpacked/p0code"],
    ["Linux", "arm64", "linux-arm64-unpacked/resources", "linux-arm64-unpacked/p0code"],
  ] as const)(
    "probes the packaged %s %s executable",
    ([platform, arch, resourcesPath, executable]) => {
      const commands: string[] = [];
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          commands.push((command as unknown as { readonly command: string }).command);
          return Effect.succeed(mockProcess(0));
        }),
      );
      return Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makePackagedAppFixture({ resourcesPath });
          const input = { stageDistDir: fixture.stageDistDir, arch };
          if (platform === "macOS") yield* validateMacPackagedPayload(input);
          else yield* validateLinuxPackagedPayload(input);
          assert.deepEqual(commands, [NodePath.join(fixture.stageDistDir, executable)]);
        }),
      ).pipe(Effect.provide(spawner));
    },
  );

  it.effect("never runs an untrusted macOS bundle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const marker = path.join(yield* fs.makeTempDirectoryScoped(), "ran");
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`,
        });
        yield* validateMacPackagedPayload({ stageDistDir: fixture.stageDistDir });
        assert.isFalse(yield* fs.exists(marker));
      }),
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true" } }),
        ),
      ),
    ),
  );

  it.effect("packages the macOS preview's PR bundle as untrusted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* fs.readFileString(
        yield* path.fromFileUrl(
          new URL("../.github/workflows/desktop-macos-preview-publish.yml", import.meta.url),
        ),
      );
      const { jobs } = yield* Schema.decodeEffect(
        fromYaml(
          Schema.Struct({
            jobs: Schema.Record(
              Schema.String,
              Schema.Struct({
                uses: Schema.optional(Schema.String),
                with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
              }),
            ),
          }),
        ),
      )(workflow);
      const packaging = Object.values(jobs).filter(
        (job) => job.uses === "./.github/workflows/release-desktop.yml",
      );
      assert.isNotEmpty(packaging);
      for (const job of packaging) assert.strictEqual(job.with?.untrusted_bundle, true);
    }),
  );

  it("uses explicitly configured macOS passkey domains", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "abc1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_PASSKEY_RP_DOMAINS: "passkeys.example.com",
    });

    assert.deepStrictEqual(configuration, {
      appId: "tw.yhw.p0code",
      teamId: "ABC1234567",
      rpDomains: ["passkeys.example.com"],
      provisioningProfilePath: "/tmp/t3code.provisionprofile",
    });
  });

  it("normalizes explicit macOS passkey RP domains and renders required entitlements", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_PASSKEY_RP_DOMAINS: " Passkeys.Example.com,passkeys.example.com,passkeys.example.org ",
    });
    const entitlements = renderMacPasskeyEntitlements(configuration, {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });

    assert.deepStrictEqual(configuration.rpDomains, [
      "passkeys.example.com",
      "passkeys.example.org",
    ]);
    assert.include(entitlements, "<string>ABC1234567.tw.yhw.p0code</string>");
    assert.include(entitlements, "<string>webcredentials:passkeys.example.org</string>");
    assert.include(entitlements, "<string>webcredentials:passkeys.example.com</string>");
    assert.include(entitlements, "<key>com.apple.security.cs.allow-jit</key>");
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    assert.match(entitlements, /<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/u);
    assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/u);
    assert.notInclude(entitlements, "keychain-access-groups");
    assert.notInclude(entitlements, "com.apple.developer.web-browser.public-key-credential");
  });

  it("grants in-app browser passkey entitlements only when the provisioning profile does", () => {
    const configuration = { appId: "com.t3tools.t3code", teamId: "ABC1234567" };
    const profile = (entitlements: string, outside = "") =>
      `0\x82\x1f\x9a\x06\t*\x86H<?xml version="1.0"?><plist version="1.0"><dict>${outside}<key>Entitlements</key><dict>${entitlements}</dict></dict></plist>\x00\x01`;
    const teamWildcardGroups = `<key>keychain-access-groups</key>
      <array>
        <string>ABC1234567.*</string>
        <string>com.apple.token</string>
      </array>`;

    assert.deepStrictEqual(resolveMacWebAuthnEntitlements(profile(""), configuration), {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile("<key>keychain-access-groups</key><array><string>OTHERTEAM1.*</string></array>"),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `<!-- ${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key><true/> -->
          <key>com.apple.developer.web-browser.public-key-credential</key><false/>`,
          teamWildcardGroups,
        ),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key>
          <true/>`,
        ),
        configuration,
      ),
      {
        touchIdKeychainAccessGroup: "ABC1234567.com.t3tools.t3code.webauthn",
        browserPasskeys: true,
      },
    );

    const entitlements = renderMacPasskeyEntitlements(
      { ...configuration, rpDomains: ["passkeys.example.org"], provisioningProfilePath: "" },
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}<key>com.apple.developer.web-browser.public-key-credential</key><true/>`,
        ),
        configuration,
      ),
    );
    assert.match(
      entitlements,
      /<key>keychain-access-groups<\/key>\s*<array>\s*<string>ABC1234567\.com\.t3tools\.t3code\.webauthn<\/string>\s*<\/array>/u,
    );
    assert.match(
      entitlements,
      /<key>com\.apple\.developer\.web-browser\.public-key-credential<\/key>\s*<true\/>/u,
    );
  });

  it.effect("signs Windows builds with signtool on Windows and the jsign hook elsewhere", () =>
    Effect.gen(function* () {
      const signedWinConfig = (hostPlatform: string) =>
        createBuildConfig("win", "nsis", "1.2.3", true, false, undefined, undefined).pipe(
          Effect.map((config) => config.win as Record<string, unknown>),
          Effect.provideService(HostProcess.Platform, hostPlatform),
        );

      const onWindows = yield* signedWinConfig("win32");
      assert.equal((onWindows.azureSignOptions as Record<string, unknown>).publisherName, "T3");
      assert.notProperty(onWindows, "signtoolOptions");

      const onLinux = yield* signedWinConfig("linux");
      assert.notProperty(onLinux, "azureSignOptions");
      const signtoolOptions = onLinux.signtoolOptions as Record<string, unknown>;
      assert.match(signtoolOptions.sign as string, /scripts[\\/]lib[\\/]windows-jsign\.ts$/);
      assert.deepStrictEqual(signtoolOptions.signingHashAlgorithms, ["sha256"]);
      assert.deepStrictEqual(signtoolOptions.publisherName, ["T3"]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "T3",
              AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
              AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
              AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
            },
          }),
        ),
      ),
    ),
  );

  it.effect("stages the Linux CLI archive verbatim with its SHA-256 sidecar", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wsl-runtime-stage-" });
        const sourceArchivePath = yield* makeLinuxCliArchiveFixture({
          root,
          stem: "p0-1.2.3-linux-x64",
        });
        const stageAppDir = path.join(root, "app");
        const archivePath = path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_EXTRA_RESOURCE.from);
        const hashPath = path.join(stageAppDir, WSL_RUNTIME_ARCHIVE_HASH_EXTRA_RESOURCE.from);

        yield* stageWslRuntimeArchive({ sourceArchivePath, archivePath, hashPath });

        const [source, staged] = yield* Effect.all([
          fs.readFile(sourceArchivePath),
          fs.readFile(archivePath),
        ]);
        assert.deepStrictEqual(staged, source);
        const hash = yield* fs.readFileString(hashPath);
        assert.equal(hash, `${NodeCrypto.createHash("sha256").update(source).digest("hex")}\n`);
      }),
    ),
  );
});

it.effect("renders OS service manifests and install scripts for p0d backend packages", () =>
  Effect.sync(() => {
    const plist = renderMacLaunchdPlist({
      binaryPath: "/Users/test/.p0code/bin/p0d",
      homeDir: "/Users/test/.p0code/userdata",
      readyFilePath: "/Users/test/.p0code/userdata/p0d-ready.json",
      legacyServerCmd: "node /Users/test/.p0code/p0d/sidecar/apps/server/dist/bin.mjs",
      logDir: "/Users/test/.p0code/userdata/logs",
    });
    assert.include(plist, `<string>${P0D_LAUNCHD_LABEL}</string>`);
    assert.include(plist, "<string>serve</string>");
    assert.include(plist, "<string>--ready-file</string>");
    assert.include(plist, "<string>--legacy-server</string>");

    const macInstall = renderMacBackendInstallScript();
    assert.include(macInstall, "launchctl bootstrap");
    assert.include(macInstall, P0D_LAUNCHD_LABEL);

    const systemd = renderLinuxSystemdUnit({
      binaryPath: "/home/test/.p0code/bin/p0d",
      homeDir: "/home/test/.p0code/userdata",
      readyFilePath: "/home/test/.p0code/userdata/p0d-ready.json",
      legacyServerCmd: "node /home/test/sidecar/bin.mjs",
    });
    assert.include(systemd, "ExecStart=/home/test/.p0code/bin/p0d serve");
    assert.include(systemd, "WantedBy=default.target");

    const linuxInstall = renderLinuxBackendInstallScript();
    assert.include(linuxInstall, "systemctl --user enable --now");
    assert.include(linuxInstall, P0D_SYSTEMD_UNIT_NAME);

    const winInstall = renderWindowsBackendInstallScript();
    assert.include(winInstall, "Register-ScheduledTask");
    assert.include(winInstall, P0D_WINDOWS_TASK_NAME);

    assert.equal(backendArchiveFileName("0.2.0", "mac", "arm64"), "p0d-0.2.0-darwin-arm64.tar.gz");
    assert.equal(backendArchiveFileName("0.2.0", "linux", "x64"), "p0d-0.2.0-linux-x64.tar.gz");
    assert.equal(backendArchiveFileName("0.2.0", "win", "x64"), "p0d-0.2.0-windows-x64.zip");

    const macCandidates = resolveP0dDistCandidates("/repo", "mac", "arm64");
    assert.include(macCandidates, "/repo/apps/p0d/dist/darwin-arm64/p0d");
    const winCandidates = resolveP0dDistCandidates("/repo", "win", "x64");
    assert.include(winCandidates, "/repo/apps/p0d/dist/windows-amd64/p0d.exe");

    assert.deepStrictEqual(resolveP0dGoTargets("mac", "universal"), [
      "darwin/arm64",
      "darwin/amd64",
    ]);
    assert.deepStrictEqual(resolveP0dGoTargets("linux", "x64"), ["linux/amd64"]);
    assert.deepStrictEqual(resolveP0dGoTargets("win", "arm64"), ["windows/arm64"]);
  }),
);

it.effect(
  "packages separate mac, linux, and windows backend archives with sidecar and optional p0d binary",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "p0code-backend-pkg-test-" });
      const serverDistDir = path.join(root, "server-dist");
      const outputDir = path.join(root, "release");
      const p0dBin = path.join(root, "apps/p0d/dist/darwin-arm64/p0d");
      yield* fs.makeDirectory(path.join(serverDistDir, "client"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(p0dBin), { recursive: true });
      yield* fs.writeFileString(path.join(serverDistDir, "bin.mjs"), "console.log('sidecar');\n");
      yield* fs.writeFileString(path.join(serverDistDir, "client/index.html"), "<html></html>\n");
      yield* fs.writeFileString(p0dBin, "#!/bin/sh\necho p0d\n");

      const macArchive = yield* buildBackendArtifact({
        repoRoot: root,
        serverDistDir,
        serverRuntimeExternalDependencies: { "node-pty": "1.0.0" },
        platform: "mac",
        arch: "arm64",
        appVersion: "0.2.0",
        outputDir,
        verbose: false,
      });
      assert.equal(path.basename(macArchive), "p0d-0.2.0-darwin-arm64.tar.gz");
      assert.isTrue(yield* fs.exists(macArchive));

      const tarList = yield* spawner.spawn(
        ChildProcess.make("tar", ["-tzf", macArchive], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const macEntries = yield* tarList.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
      );
      assert.equal(Number(yield* tarList.exitCode), 0);
      assert.include(macEntries, "p0d-0.2.0-darwin-arm64/bin/p0d");
      assert.include(macEntries, "p0d-0.2.0-darwin-arm64/sidecar/apps/server/dist/bin.mjs");
      assert.include(macEntries, `p0d-0.2.0-darwin-arm64/service/${P0D_LAUNCHD_LABEL}.plist`);
      assert.include(macEntries, "p0d-0.2.0-darwin-arm64/install.sh");

      yield* fs.makeDirectory(path.join(root, "scripts"), { recursive: true });
      yield* fs.copyFile(
        path.join(import.meta.dirname, "install-linux-desktop.sh"),
        path.join(root, "scripts/install-linux-desktop.sh"),
      );
      const linuxArchive = yield* buildBackendArtifact({
        repoRoot: root,
        serverDistDir,
        serverRuntimeExternalDependencies: { "node-pty": "1.0.0" },
        platform: "linux",
        arch: "x64",
        appVersion: "0.2.0",
        outputDir,
        verbose: false,
      });
      assert.equal(path.basename(linuxArchive), "p0d-0.2.0-linux-x64.tar.gz");
      const linuxList = yield* spawner.spawn(
        ChildProcess.make("tar", ["-tzf", linuxArchive], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const linuxEntries = yield* linuxList.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
      );
      assert.equal(Number(yield* linuxList.exitCode), 0);
      assert.include(linuxEntries, `p0d-0.2.0-linux-x64/service/${P0D_SYSTEMD_UNIT_NAME}`);
      assert.include(linuxEntries, "p0d-0.2.0-linux-x64/install.sh");
      assert.include(linuxEntries, "p0d-0.2.0-linux-x64/install-linux-desktop.sh");

      const winArchive = yield* buildBackendArtifact({
        repoRoot: root,
        serverDistDir,
        serverRuntimeExternalDependencies: { "node-pty": "1.0.0" },
        platform: "win",
        arch: "x64",
        appVersion: "0.2.0",
        outputDir,
        verbose: false,
      });
      assert.equal(path.basename(winArchive), "p0d-0.2.0-windows-x64.zip");
      assert.isTrue(yield* fs.exists(winArchive));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("always includes Windows server.asar and the server compile-cache hook", () =>
  Effect.gen(function* () {
    const winGuiOnly = yield* createBuildConfig(
      "win",
      "nsis",
      "0.2.0",
      false,
      false,
      undefined,
      undefined,
      false,
      "x64",
    );
    const extraResources = winGuiOnly.extraResources as ReadonlyArray<{
      readonly from?: string;
    }>;
    assert.isString(winGuiOnly.afterPack);
    assert.isTrue(
      extraResources.some((entry) => entry.from === "apps/desktop/prod-resources/windows-server"),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ships p0d from resources/p0d on every platform, outside app.asar", () =>
  Effect.gen(function* () {
    for (const platform of ["mac", "linux", "win"] as const) {
      const config = yield* createBuildConfig(
        platform,
        platform === "mac" ? "dmg" : platform === "win" ? "nsis" : "AppImage",
        "0.2.0",
        false,
        false,
        undefined,
        undefined,
        false,
        "x64",
      );
      const extraResources = config.extraResources as ReadonlyArray<{
        readonly from?: string;
        readonly to?: string;
      }>;
      assert.isTrue(
        extraResources.some(
          (entry) => entry.from === "apps/desktop/prod-resources/p0d" && entry.to === "p0d",
        ),
        `${platform} build config should stage resources/p0d`,
      );
    }
    assert.include(DESKTOP_FILE_EXCLUSIONS, "!apps/desktop/prod-resources/p0d/**/*");
  }).pipe(Effect.provide(NodeServices.layer)),
);
