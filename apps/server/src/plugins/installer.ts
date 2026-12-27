import { importInstalledBundle } from "./bundle.ts";
// @effect-diagnostics nodeBuiltinImport:off -- Installer publishes immutable bundle directories and host package symlinks.
import {
  PluginInstallRecord,
  PluginCapability,
  PluginManifest,
  PluginOperationError,
  pluginHttpRouteAuth,
  pluginHttpRoutePath,
  type PluginShopUpdateInput,
} from "@t3tools/contracts";
import { PLUGIN_API_VERSION } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import { readGithub, readArchive, type Bundle } from "./installSources.ts";
import { buildFromRepository, buildFromSource, parseRepositorySource } from "./sourceBuild.ts";
import { ServerConfig } from "../config.ts";
import {
  BUILTIN_DEPLOY_PROVIDER_IDS,
  BUILTIN_DEPLOY_SECRET_PREFIX,
} from "../deploy/BuiltinDeployProviders.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { PluginHost } from "./PluginHost.ts";
import { isValidPluginId, isValidVersionSegment } from "./installedPaths.ts";
import { readInstallRecord, writeInstallRecord } from "./installRecords.ts";

const decodeManifest = Schema.decodeSync(Schema.fromJsonString(PluginManifest));

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

type ReviewedUpdate = NonNullable<PluginShopUpdateInput["reviewed"]>;
export const reviewedPluginChanged =
  "The reviewed plugin release changed. Check for updates and review again.";

// Check before downloading, then under the installer lock before writing any files.
export function matchesReviewedInstall(
  record: PluginInstallRecord | null | undefined,
  reviewed: ReviewedUpdate,
) {
  if (
    !record ||
    record.activeVersion !== reviewed.installedVersion ||
    record.stagedVersion !== null ||
    record.versions.some((v) => v.version === reviewed.version)
  )
    return false;
  const active = record.versions.find((v) => v.version === record.activeVersion);
  return (
    active?.consented === true && active.source.kind === "catalog" && active.source.id === record.id
  );
}

function sameAccess(active: PluginManifest, next: PluginManifest) {
  const routes = (manifest: PluginManifest) =>
    manifest.httpRoutes.map(
      (route) => pluginHttpRouteAuth(route) + " " + pluginHttpRoutePath(route),
    );
  return (
    sameSet(active.capabilities, next.capabilities) &&
    sameSet(active.externalServices, next.externalServices) &&
    sameSet(routes(active), routes(next)) &&
    Boolean(active.signIn) === Boolean(next.signIn) &&
    active.unofficial === next.unofficial
  );
}

/** What a shop entry promised before the host downloaded its bundle. */
export interface BundleExpectation {
  readonly reviewed?: ReviewedUpdate;
  readonly id?: string;
  readonly version?: string;
  readonly capabilities?: ReadonlyArray<PluginCapability>;
  /** The API version the shop declared; absent means it did not declare one. */
  readonly apiVersion?: number;
}

export interface BackgroundInstall {
  readonly source: string;
  readonly status: "installing" | "waiting-for-approval" | "failed";
  readonly pluginId?: string;
  readonly error?: string;
}

export interface InstallerOptions {
  readonly github?: (source: string) => Promise<Bundle>;
  readonly hostPackages?: Readonly<Record<string, string>>;
  readonly buildSource?: (dir: string) => Promise<Bundle>;
  readonly buildRepository?: (repository: {
    readonly url: string;
    readonly ref: string | undefined;
  }) => Promise<Bundle>;
}

/**
 * The host's copies of the packages a plugin may leave external. The packaged desktop server
 * inlines them, so none are on disk there and a plugin must bundle its own.
 */
export const hostPackagePaths = (
  resolve: (name: string) => string = (name) => import.meta.resolve(name),
): Readonly<Record<string, string>> => {
  const require = NodeModule.createRequire(import.meta.url);
  const names = [
    "effect",
    "@t3tools/plugin-api",
    "@t3tools/contracts",
    "@effect/platform-node",
    "@effect/platform-node-shared",
  ];
  return Object.fromEntries(
    names.flatMap((name) => {
      let entry: string;
      try {
        entry = resolve(name);
      } catch {
        return [];
      }
      let dir = NodePath.dirname(NodeURL.fileURLToPath(entry));
      while (dir !== NodePath.dirname(dir)) {
        try {
          const metadata: unknown = require(NodePath.join(dir, "package.json"));
          if (
            typeof metadata === "object" &&
            metadata !== null &&
            "name" in metadata &&
            metadata.name === name
          )
            return [[name, dir] as const];
        } catch {}
        dir = NodePath.dirname(dir);
      }
      return [];
    }),
  );
};

export const linkHostPackages = async (dir: string, packages: Readonly<Record<string, string>>) => {
  for (const [name, target] of Object.entries(packages)) {
    const destination = NodePath.join(dir, "node_modules", name);
    await NodeFSP.mkdir(NodePath.dirname(destination), { recursive: true });
    await NodeFSP.symlink(target, destination, "junction");
  }
};

export const makeInstaller = Effect.fn("PluginInstaller.make")(function* (
  options: InstallerOptions = {},
) {
  const { stateDir } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const assertCanBuild = () => {
    if (platform === "win32")
      throw new Error("Source build failed: building from source is not supported on Windows.");
  };
  const host = yield* PluginHost;
  const secrets = yield* ServerSecretStore;
  const bundledIds = new Set([
    ...(yield* host.snapshot).plugins
      .filter((plugin) => plugin.origin === "bundled")
      .map((plugin) => plugin.manifest.id),
    ...BUILTIN_DEPLOY_PROVIDER_IDS,
  ]);
  const lock = yield* Semaphore.make(1);
  const root = NodePath.join(stateDir, "installed-plugins");
  const io = <A>(id: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) =>
        new PluginOperationError({
          pluginId: id,
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  const record = async (id: string) => {
    if (!isValidPluginId(id)) throw new Error("Invalid plugin id.");
    if (bundledIds.has(id))
      throw new Error("This plugin is built into this version of the server.");
    const value = await readInstallRecord(stateDir, id);
    if (!value || value.id !== id) throw new Error("Plugin is not installed.");
    return value;
  };
  const manifestFor = async (id: string, version: string) => {
    const manifest = decodeManifest(
      await NodeFSP.readFile(NodePath.join(root, id, version, "manifest.json"), "utf8"),
    );
    if (
      manifest.id !== id ||
      manifest.version !== version ||
      (manifest.apiVersion !== undefined && manifest.apiVersion !== PLUGIN_API_VERSION)
    )
      throw new Error("Installed manifest identity or API version mismatch.");
    return manifest;
  };
  const list = Effect.gen(function* () {
    const snapshot = yield* host.snapshot;
    const installations = yield* io("", async () => {
      const ids = await NodeFSP.readdir(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const records: PluginInstallRecord[] = [];
      for (const id of ids.filter(isValidPluginId)) {
        const value = await readInstallRecord(stateDir, id);
        if (value) records.push(value);
      }
      return records;
    });
    const stagedManifests = yield* io("", () =>
      Promise.all(
        installations
          .filter((item) => item.stagedVersion !== null)
          .map((item) => manifestFor(item.id, item.stagedVersion!)),
      ),
    );
    return { snapshot, installations, stagedManifests };
  });
  const accept = Effect.fn("PluginInstaller.accept")(function* (
    bundle: Bundle,
    origin: PluginInstallRecord["versions"][number]["source"],
    expected: BundleExpectation = {},
  ) {
    const installedAt = DateTime.formatIso(yield* DateTime.now);
    const snapshot = yield* host.snapshot;
    return yield* io(expected.id ?? "", async () => {
      let manifest: PluginManifest;
      try {
        manifest = decodeManifest(bundle.manifest);
      } catch {
        throw new Error(
          "No valid manifest.json. Choose a prebuilt plugin bundle with a compatible manifest.",
        );
      }
      if (!isValidVersionSegment(manifest.version)) throw new Error("Invalid plugin version.");
      if (expected.id && manifest.id !== expected.id)
        throw new Error("The shop entry id does not match the manifest it downloads.");
      if (expected.version && manifest.version !== expected.version)
        throw new Error("The shop entry version does not match the manifest it downloads.");
      if (expected.capabilities && !sameSet(manifest.capabilities, expected.capabilities))
        throw new Error("The shop entry capabilities do not match the manifest it downloads.");
      if (
        expected.apiVersion !== undefined &&
        (manifest.apiVersion ?? PLUGIN_API_VERSION) !== expected.apiVersion
      )
        throw new Error("The shop entry API version does not match the manifest it downloads.");
      if (
        bundledIds.has(manifest.id) ||
        snapshot.plugins.some(
          (plugin) => plugin.manifest.id === manifest.id && plugin.origin === "bundled",
        )
      )
        throw new Error("This plugin is built into this version of the server.");
      if (manifest.apiVersion !== undefined && manifest.apiVersion !== PLUGIN_API_VERSION)
        throw new Error("Incompatible plugin API. Update p0code or the plugin.");
      const bundleSha256 = NodeCrypto.createHash("sha256").update(bundle.code).digest("hex");
      const old = await readInstallRecord(stateDir, manifest.id);
      if (old && old.id !== manifest.id) throw new Error("Install record id mismatch.");
      if (
        expected.reviewed &&
        (origin.kind !== "catalog" ||
          origin.id !== manifest.id ||
          expected.reviewed.version !== manifest.version ||
          !matchesReviewedInstall(old, expected.reviewed))
      ) {
        throw new Error(reviewedPluginChanged);
      }
      if (old?.versions.some((version) => version.version === manifest.version))
        throw new Error("This version is already installed. Install a new version instead.");
      const parent = NodePath.join(root, manifest.id);
      await NodeFSP.mkdir(parent, { recursive: true });
      const temporary = NodePath.join(parent, `.stage-${NodeCrypto.randomUUID()}`);
      await NodeFSP.mkdir(temporary);
      try {
        await NodeFSP.writeFile(
          NodePath.join(temporary, "manifest.json"),
          JSON.stringify(manifest),
        );
        await NodeFSP.writeFile(NodePath.join(temporary, "plugin.mjs"), bundle.code);
        await linkHostPackages(temporary, options.hostPackages ?? hostPackagePaths());
        await NodeFSP.rename(temporary, NodePath.join(parent, manifest.version));
      } finally {
        await NodeFSP.rm(temporary, { recursive: true, force: true });
      }
      const next: PluginInstallRecord = {
        id: manifest.id,
        activeVersion: old?.activeVersion ?? null,
        previousVersion: old?.previousVersion ?? null,
        versions: [
          ...(old?.versions ?? []),
          {
            version: manifest.version,
            source: origin,
            installedAt,
            bundleSha256,
            consentedCapabilities: [],
            consented: false,
          },
        ],
        stagedVersion: manifest.version,
        removedDataAt: old?.removedDataAt ?? null,
      };
      await writeInstallRecord(stateDir, next);
      return { record: next, manifest, restartRequired: false };
    });
  });
  const resolve = (source: string, upload?: { readonly name: string; readonly data: string }) =>
    io("", async () => {
      let bundle: Bundle;
      let origin: PluginInstallRecord["versions"][number]["source"];
      // Absolute only: `owner/repo` must never mean a folder under the server's working directory.
      const local =
        NodePath.isAbsolute(source) &&
        (await NodeFSP.stat(source).then(
          (stat) => stat.isDirectory(),
          () => false,
        ));
      if (upload) {
        bundle = await readArchive(Buffer.from(upload.data, "base64"), upload.name);
        origin = { kind: "local", path: "" };
      } else if (
        !local &&
        /^(https?:|[\w.-]+\/[\w.-]+(?:@.*)?$)/.test(source) &&
        !NodePath.isAbsolute(source)
      ) {
        try {
          bundle = await (options.github ?? readGithub)(source);
        } catch (error) {
          // A repository with no usable release is built from its source. Anything else wrong
          // with a release (checksum, manifest) stays an error.
          const repository = parseRepositorySource(source);
          const message = error instanceof Error ? error.message : "";
          if (!repository || !/No release assets|No prebuilt plugin asset/.test(message))
            throw error;
          assertCanBuild();
          bundle = await (
            options.buildRepository ?? ((value) => buildFromRepository(value, stateDir))
          )(repository);
        }
        origin = { kind: "github", url: source };
      } else if (local) {
        const dir = NodePath.resolve(source);
        const prebuilt = await NodeFSP.access(NodePath.join(dir, "plugin.mjs")).then(
          () => true,
          () => false,
        );
        if (prebuilt) {
          try {
            bundle = {
              manifest: await NodeFSP.readFile(NodePath.join(dir, "manifest.json"), "utf8"),
              code: await NodeFSP.readFile(NodePath.join(dir, "plugin.mjs")),
            };
          } catch {
            throw new Error(
              "No manifest.json + plugin.mjs bundle. Choose a prebuilt plugin folder.",
            );
          }
        } else {
          assertCanBuild();
          bundle = await (options.buildSource ?? ((value) => buildFromSource(value, stateDir)))(
            dir,
          );
        }
        origin = { kind: "local", path: dir };
      } else if (/\.(zip|tgz|tar\.gz)$/.test(source) && NodePath.isAbsolute(source)) {
        bundle = await readArchive(await NodeFSP.readFile(source), source);
        origin = { kind: "local", path: source };
      } else {
        throw new Error(
          "No plugin bundle at this path. Choose a folder, archive, GitHub URL, or shop entry.",
        );
      }
      return { bundle, origin };
    });
  const stage = Effect.fn("PluginInstaller.stage")(function* (
    source: string,
    expectedId?: string,
    upload?: { readonly name: string; readonly data: string },
  ) {
    const resolved = yield* resolve(source, upload);
    // Only the write is locked: a source build takes minutes and must not block removing a plugin.
    return yield* lock.withPermits(1)(
      accept(resolved.bundle, resolved.origin, expectedId ? { id: expectedId } : {}),
    );
  });
  const activate = Effect.fn("PluginInstaller.activate")(function* (
    next: PluginInstallRecord,
    manifest: PluginManifest,
  ) {
    const installed = next.versions.find((version) => version.version === manifest.version);
    const plugin = yield* io(next.id, () =>
      importInstalledBundle(
        NodePath.join(root, next.id, manifest.version),
        manifest,
        installed?.bundleSha256,
      ),
    );
    yield* io(next.id, () => writeInstallRecord(stateDir, next));
    yield* host.replace(next.id, plugin);
    return { record: next, manifest, restartRequired: false };
  });
  const activateStaged = (record: PluginInstallRecord, manifest: PluginManifest) =>
    activate(
      {
        ...record,
        activeVersion: manifest.version,
        previousVersion: record.activeVersion,
        stagedVersion: null,
        versions: record.versions.map((version) =>
          version.version === manifest.version
            ? { ...version, consented: true, consentedCapabilities: manifest.capabilities }
            : version,
        ),
      },
      manifest,
    );
  const installBundle = Effect.fn("PluginInstaller.installBundle")(function* (input: {
    readonly bundle: Bundle;
    readonly origin: PluginInstallRecord["versions"][number]["source"];
    readonly expected: BundleExpectation;
  }) {
    const staged = yield* accept(input.bundle, input.origin, input.expected);
    const reviewed = input.expected.reviewed;
    if (!reviewed?.activateIfUnchanged) return staged;

    // Keep the existing installation running if its effective access can't be verified.
    const active = (yield* host.snapshot).plugins.find(
      (plugin) =>
        plugin.origin === "installed" &&
        plugin.manifest.id === staged.record.id &&
        plugin.manifest.version === reviewed.installedVersion,
    );
    const previous = staged.record.versions.find(
      (version) => version.version === reviewed.installedVersion,
    );
    if (
      !active ||
      // A load failure has no live plugin. Replacing it would enable it as a new install.
      (active.state === "failed" && !active.enabled) ||
      !previous ||
      !sameSet(previous.consentedCapabilities, staged.manifest.capabilities) ||
      !sameAccess(active.manifest, staged.manifest)
    )
      return staged;
    const updated = yield* activateStaged(staged.record, staged.manifest);
    // Host.replace records startup failures in the snapshot instead of throwing. Keep the
    // installer lock while restoring the old record and code so no other update can interleave.
    const id = staged.record.id;
    const status = (yield* host.snapshot).plugins.find((plugin) => plugin.manifest.id === id);
    if (status?.state !== "failed") return updated;

    // Keep the failed release on disk, unapproved, so the next check won't offer it again.
    yield* activate({ ...staged.record, stagedVersion: null }, active.manifest);
    const restored = (yield* host.snapshot).plugins.find((plugin) => plugin.manifest.id === id);
    return yield* new PluginOperationError({
      pluginId: id,
      message:
        restored?.state === "running"
          ? "Plugin update failed to start. Previous version restored."
          : "Plugin update failed to start. Check the plugin status.",
    });
  });
  /**
   * Installs started by `installInBackground`, newest state per source. A source build takes
   * minutes, longer than an agent's call may wait. Memory only: a restart forgets them.
   */
  const backgroundInstalls = new Map<string, BackgroundInstall>();
  const installInBackground = Effect.fn("PluginInstaller.installInBackground")(function* (
    source: string,
  ) {
    if (backgroundInstalls.get(source)?.status === "installing") return;
    backgroundInstalls.set(source, { source, status: "installing" });
    yield* stage(source).pipe(
      Effect.matchEffect({
        onSuccess: ({ record }) =>
          Effect.sync(() => {
            backgroundInstalls.set(source, {
              source,
              status: "waiting-for-approval",
              pluginId: record.id,
            });
          }),
        onFailure: (error) =>
          Effect.logWarning("Plugin install failed", { source, error: error.message }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                backgroundInstalls.set(source, {
                  source,
                  status: "failed",
                  error: error.message,
                });
              }),
            ),
          ),
      }),
      Effect.forkDetach,
    );
  });
  const update = Effect.fn("PluginInstaller.update")(function* (input: {
    readonly id: string;
    readonly source?: string;
    readonly upload?: { readonly name: string; readonly data: string };
  }) {
    const old = yield* io(input.id, () => record(input.id));
    const last = old.versions.at(-1)?.source;
    if (!input.source && !input.upload && last?.kind === "catalog")
      return yield* new PluginOperationError({
        pluginId: input.id,
        message: "Update this plugin from the Shop tab.",
      });
    const source =
      input.source ??
      (last?.kind === "local" ? last.path : last?.kind === "github" ? last.url : undefined);
    if (!source && !input.upload)
      return yield* new PluginOperationError({
        pluginId: input.id,
        message: "Provide an update source.",
      });
    return yield* stage(source ?? "", input.id, input.upload);
  });
  return {
    list,
    installInBackground,
    backgroundInstalls: Effect.sync(() => [...backgroundInstalls.values()]),
    install: (input: {
      readonly source: string;
      readonly upload?: { readonly name: string; readonly data: string };
    }) =>
      stage(input.source, undefined, input.upload).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Plugin install failed", {
            source: input.source,
            error: error.message,
          }),
        ),
      ),
    installBundle: (input: {
      readonly bundle: Bundle;
      readonly origin: PluginInstallRecord["versions"][number]["source"];
      readonly expected: BundleExpectation;
    }) => lock.withPermits(1)(installBundle(input)),
    update,
    consent: (input: {
      readonly id: string;
      readonly version: string;
      readonly capabilities: ReadonlyArray<PluginCapability>;
    }) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const old = yield* io(input.id, () => record(input.id));
          if (old.stagedVersion !== input.version)
            return yield* new PluginOperationError({
              pluginId: input.id,
              message: "This version is not staged.",
            });
          const manifest = yield* io(input.id, () => manifestFor(input.id, input.version));
          if (!sameSet(input.capabilities, manifest.capabilities))
            return yield* new PluginOperationError({
              pluginId: input.id,
              message: "Consent must match all declared capabilities.",
            });
          return yield* activateStaged(old, manifest);
        }),
      ),
    rollback: (input: { readonly id: string }) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const old = yield* io(input.id, () => record(input.id));
          const previous = old.versions.find((version) => version.version === old.previousVersion);
          if (!previous?.consented)
            return yield* new PluginOperationError({
              pluginId: input.id,
              message: "No consented previous version to restore.",
            });
          const manifest = yield* io(input.id, () => manifestFor(input.id, previous.version));
          if (
            !manifest.capabilities.every((capability) =>
              previous.consentedCapabilities.includes(capability),
            )
          )
            return yield* new PluginOperationError({
              pluginId: input.id,
              message: "Previous version needs consent.",
            });
          return yield* activate(
            {
              ...old,
              activeVersion: previous.version,
              previousVersion: old.activeVersion,
              stagedVersion: null,
            },
            manifest,
          );
        }),
      ),
    remove: (input: { readonly id: string; readonly purgeData: boolean }) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const old = yield* io(input.id, () => record(input.id));
          yield* host.replace(input.id, null);
          if (input.purgeData) {
            if (!secrets.list)
              return yield* new PluginOperationError({
                pluginId: input.id,
                message: "Secret store cannot enumerate secrets for purge.",
              });
            // The separator also occurs in ids. Exclude nested namespaces, including
            // plugins removed without a purge and plugins that failed to load.
            const prefix = `plugin-${input.id}-`;
            const installedIds = yield* io(input.id, () => NodeFSP.readdir(root));
            const protectedPrefixes = [...bundledIds, ...installedIds.filter(isValidPluginId)]
              .map((id) => `plugin-${id}-`)
              .filter((other) => other !== prefix && other.startsWith(prefix));
            const names = (yield* secrets
              .list(prefix)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new PluginOperationError({ pluginId: input.id, message: error.message }),
                ),
              )).filter(
              (name) =>
                !name.startsWith(BUILTIN_DEPLOY_SECRET_PREFIX) &&
                !name.startsWith("plugin-route-secret-") &&
                !protectedPrefixes.some((other) => name.startsWith(other)),
            );
            yield* Effect.forEach(names, (name) => secrets.remove(name), { discard: true }).pipe(
              Effect.mapError(
                (error) => new PluginOperationError({ pluginId: input.id, message: error.message }),
              ),
            );
            yield* secrets
              .remove(`plugin-route-secret-${input.id}`)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new PluginOperationError({ pluginId: input.id, message: error.message }),
                ),
              );
          }
          const next: PluginInstallRecord = {
            ...old,
            activeVersion: null,
            previousVersion: null,
            stagedVersion: null,
            versions: [],
            removedDataAt: input.purgeData
              ? DateTime.formatIso(yield* DateTime.now)
              : old.removedDataAt,
          };
          yield* io(input.id, async () => {
            if (input.purgeData)
              await NodeFSP.rm(NodePath.join(stateDir, "plugins", input.id), {
                recursive: true,
                force: true,
              });
            for (const version of old.versions)
              await NodeFSP.rm(NodePath.join(root, input.id, version.version), {
                recursive: true,
                force: true,
              });
            await writeInstallRecord(stateDir, next);
          });
          return { record: next, manifest: null, restartRequired: false };
        }),
      ),
  };
});

export class PluginInstaller extends Context.Service<
  PluginInstaller,
  Effect.Success<ReturnType<typeof makeInstaller>>
>()("p0/plugins/installer/PluginInstaller") {}
export const layer = Layer.effect(PluginInstaller, makeInstaller());
