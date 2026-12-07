// @effect-diagnostics nodeBuiltinImport:off -- Paths are checked the way the installer resolves them.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginInstaller from "../../../plugins/installer.ts";
import { parseRepositorySource } from "../../../plugins/sourceBuild.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { type P0Namespace, P0ApiError, method } from "./api.ts";

export type PluginsServices =
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | PluginInstaller.PluginInstaller;

const NAMESPACE = "plugins";

/**
 * What `install` accepts: an absolute path on the server (drive letters and UNC shares on Windows),
 * a GitHub URL, or `owner/repo[@tag]`. `owner/repo` is also a valid relative path; the server's own
 * folders are never meant.
 */
export const isInstallSource = (
  source: string,
  path: Pick<typeof NodePath, "isAbsolute"> = NodePath,
) =>
  path.isAbsolute(source) ||
  source.startsWith("https://") ||
  parseRepositorySource(source) !== null;

const failure = (error: { readonly message: string }) => new P0ApiError({ detail: error.message });

/** Staging a plugin can build it on the host, so it takes full access. */
const assertFullAccessCaller = loadCaller().pipe(
  Effect.tap((caller) =>
    assertFullAccess(
      caller,
      "Installing a plugin needs a full-access/default thread. Ask the user to add it in Settings → Plugins.",
    ),
  ),
  Effect.mapError(failure),
);

const list = method(NAMESPACE, {
  name: "list",
  doc: "Sideloaded plugins and the installs started since the server last started.",
  input: Schema.Struct({}),
  output: Schema.Struct({
    installed: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        activeVersion: Schema.optionalKey(Schema.String),
        waitingForApproval: Schema.optionalKey(Schema.String),
      }),
    ),
    installs: Schema.Array(
      Schema.Struct({
        source: Schema.String,
        status: Schema.Literals(["installing", "waiting-for-approval", "failed"]),
        pluginId: Schema.optionalKey(Schema.String),
        error: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  run: Effect.fn("p0.plugins.list")(function* () {
    const installer = yield* PluginInstaller.PluginInstaller;
    const { installations } = yield* installer.list.pipe(Effect.mapError(failure));
    return {
      installed: installations
        .filter((record) => record.versions.length > 0)
        .map((record) => ({
          id: record.id,
          ...(record.activeVersion === null ? {} : { activeVersion: record.activeVersion }),
          ...(record.stagedVersion === null ? {} : { waitingForApproval: record.stagedVersion }),
        })),
      installs: yield* installer.backgroundInstalls,
    };
  }),
});

const install = method(NAMESPACE, {
  name: "install",
  doc: "Add a plugin from an absolute folder or archive path, or a GitHub repository (owner/repo[@tag]); one without a release is built from source, which takes minutes. Returns at once; check list(). Nothing runs until the user approves it in Settings → Plugins, so tell them.",
  access: "write",
  input: Schema.Struct({
    source: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1_000)),
  }),
  output: Schema.Struct({ status: Schema.Literal("installing") }),
  run: Effect.fn("p0.plugins.install")(function* ({ source }) {
    yield* assertFullAccessCaller;
    if (!isInstallSource(source)) {
      return yield* new P0ApiError({
        detail: "Give an absolute path, a GitHub URL, or owner/repo[@tag].",
      });
    }
    yield* (yield* PluginInstaller.PluginInstaller).installInBackground(source);
    return { status: "installing" as const };
  }),
});

export const pluginsNamespace: P0Namespace<PluginsServices> = {
  name: NAMESPACE,
  doc: "Sideload p0code plugins. Plugins run inside the server with the user's rights, so only install what the user asked for.",
  methods: [list, install],
};
