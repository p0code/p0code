/**
 * The Dockerfile a Docker-based deploy builds: the folder's own, or one written from the detected
 * framework. Shared by the Docker provider (this machine) and p0server (a remote machine).
 */
import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  detectProject,
  GENERATED_DOCKERFILE_DIR,
  GENERATED_DOCKERIGNORE_HEADER,
  GENERATED_DOCKERIGNORE_NAME,
} from "./detect.ts";

export const makeDockerfileFor = (fs: FileSystem.FileSystem, path: Path.Path) =>
  /**
   * The Dockerfile to build: the folder's own, or one written from the detected framework. It
   * lives in `.p0code/` so it never shadows a Dockerfile the person wrote.
   */
  Effect.fn("dockerfileFor")(function* (context: string) {
    const detection = yield* detectProject(context).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (detection === null) {
      return yield* new PluginError({
        message: `No Dockerfile in ${context}. Add one, or use a Next.js, Node (with a start script), Vite or Create React App project, or a static folder, which p0code can build.`,
      });
    }
    const dockerfile = path.join(context, detection.dockerfile);
    if (detection.generated === null) return dockerfile;
    // A project can ship links that would put the generated files somewhere else.
    for (const target of [
      GENERATED_DOCKERFILE_DIR,
      detection.dockerfile,
      path.join(GENERATED_DOCKERFILE_DIR, GENERATED_DOCKERIGNORE_NAME),
    ]) {
      const linked = yield* fs.readLink(path.join(context, target)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (linked) {
        return yield* new PluginError({
          message: `${path.join(context, target)} is a symbolic link. Remove it, or add a Dockerfile yourself.`,
        });
      }
    }
    const write = (target: string, contents: string, refreshGenerated: boolean) => {
      const create = fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(
          Effect.andThen(fs.writeFileString(target, contents)),
          Effect.provideService(FileSystem.FileSystem, fs),
        );
      return fs.exists(target).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((present) => {
          if (!present) return create;
          if (!refreshGenerated) return Effect.void;
          return fs.readFileString(target).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.orElseSucceed(() => ""),
            // Only files p0code owns are refreshed; a hand-written one is left alone.
            Effect.flatMap((previous) =>
              previous.startsWith(GENERATED_DOCKERIGNORE_HEADER) ||
              previous.startsWith(".git\n.env\n")
                ? create
                : Effect.void,
            ),
          );
        }),
        Effect.mapError(
          (cause) =>
            new PluginError({
              message: `Could not write ${target}. Add a Dockerfile yourself or make the folder writable.`,
              cause,
            }),
        ),
      );
    };
    yield* write(dockerfile, detection.generated, false);
    if (detection.generatedDockerignore !== null) {
      yield* write(
        path.join(context, GENERATED_DOCKERFILE_DIR, GENERATED_DOCKERIGNORE_NAME),
        detection.generatedDockerignore,
        true,
      );
    }
    return dockerfile;
  });
