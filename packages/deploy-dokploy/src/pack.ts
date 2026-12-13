import dockerignore from "@balena/dockerignore";
import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { zip } from "fflate";

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 10_000;
const isPluginError = Schema.is(PluginError);
const privateNames = new Set([
  ".git",
  ".git-credentials",
  ".hg",
  ".svn",
  ".docker",
  ".terraform",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
  ".gcloud",
  ".azure",
  ".kube",
  ".wrangler",
  ".vercel",
  ".npmrc",
  ".netrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".dockercfg",
  ".pgpass",
  ".htpasswd",
  ".credentials",
  "credentials.json",
  "credentials",
  "auth.json",
]);
const forbidden = (name: string) => {
  const lower = name.toLowerCase();
  return (
    privateNames.has(lower) ||
    lower.startsWith(".env") ||
    /^\.dev\.vars(?:\..+)?$/.test(lower) ||
    /(?:^|_)id_(?:rsa|ed25519|ecdsa|dsa)(?:[._].+)?$/.test(lower) ||
    /\.(?:pem|key|p8|ppk|tfstate|p12|pfx|jks|keystore|kdbx)(?:\.backup)?$/.test(lower)
  );
};

export const packProject = Effect.fn("Dokploy.packProject")(
  function* (directory: string, projectRoot: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(projectRoot);
    const context = yield* fs.realPath(directory);
    const relative = path.relative(root, context);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new PluginError({ message: "The upload folder must be inside the project." });
    }
    const ignoreText = yield* fs.readFileString(path.join(context, ".dockerignore")).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    const ignore = dockerignore.default({ ignorecase: false }).add(ignoreText);
    const keeps = ignoreText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("!"))
      .filter((line) => line.includes("/") || line.includes("**") || !/^[*?\[]/.test(line.slice(1)))
      .map(
        (line) =>
          line
            .slice(1)
            .replace(/^\/|\/$/g, "")
            .split(/[*?[\\]/, 1)[0] ?? "",
      );
    const files: Record<string, Uint8Array> = {};
    let size = 0;
    let count = 0;

    const walk = Effect.fn("Dokploy.packProject.walk")(function* (
      folder: string,
      ignored = false,
    ): Effect.fn.Return<void, PluginError | PlatformError.PlatformError> {
      const entries = yield* fs.readDirectory(path.join(context, folder)).pipe(
        Effect.catchIf(
          () => ignored,
          () => Effect.succeed([]),
        ),
      );
      for (const name of entries) {
        if (forbidden(name)) continue;
        const relativePath = folder === "" ? name : `${folder}/${name}`;
        const absolute = path.join(context, relativePath);
        const stat = yield* fs.lstat(absolute);
        if (stat.type === "Directory") {
          const skipped = ignore.ignores(relativePath);
          const mayKeep = keeps.some(
            (literal) =>
              `${relativePath}/`.startsWith(literal) || literal.startsWith(`${relativePath}/`),
          );
          if (!skipped || mayKeep) yield* walk(relativePath, skipped);
        } else if (stat.type === "File" && !ignore.ignores(relativePath)) {
          size += Number(stat.size);
          count += 1;
          if (size > MAX_BYTES || count > MAX_FILES) {
            return yield* new PluginError({
              message:
                "Dokploy uploads are limited to 100 MiB and 10,000 files. Exclude build output in .dockerignore.",
            });
          }
          files[relativePath] = yield* fs.readFile(absolute);
        }
      }
    });
    yield* walk("");
    if (count === 0)
      return yield* new PluginError({ message: "The upload folder has no deployable files." });
    const bytes = yield* Effect.callback<Uint8Array, PluginError>((resume) => {
      const terminate = zip(files, { level: 1 }, (error, result) => {
        resume(
          error
            ? Effect.fail(new PluginError({ message: "Could not archive the project." }))
            : Effect.succeed(result),
        );
      });
      return Effect.sync(terminate);
    });
    return { bytes, dockerfile: Object.hasOwn(files, "Dockerfile") };
  },
  Effect.mapError((error) =>
    isPluginError(error)
      ? error
      : new PluginError({
          message:
            "Could not pack the project. Check folder access and .dockerignore (maximum 100 MiB / 10,000 files).",
        }),
  ),
);
