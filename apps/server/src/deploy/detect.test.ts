import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { describe, expect, it } from "vite-plus/test";

import { detectProject } from "./detect.ts";

const withProject = (
  files: Readonly<Record<string, string>>,
  check: (
    directory: string,
  ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "p0code-detect-" });
      for (const [name, contents] of Object.entries(files)) {
        const target = path.join(directory, name);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, contents);
      }
      yield* check(directory);
    }),
  ).pipe(Effect.provide(Layer.orDie(NodeServices.layer)), Effect.orDie);

describe("detectProject", () => {
  it("keeps a project's own Dockerfile", async () => {
    await withProject({ Dockerfile: "FROM nginx:alpine\n" }, (directory) =>
      Effect.gen(function* () {
        expect(yield* detectProject(directory)).toEqual({
          framework: "dockerfile",
          dockerfile: "Dockerfile",
          generated: null,
        });
      }),
    ).pipe(Effect.runPromise);
  });

  it("writes a Next.js Dockerfile with the project's package manager", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          dependencies: { next: "16.0.0", react: "19.0.0" },
          scripts: { build: "next build", start: "next start" },
        }),
        "bun.lock": "",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.framework).toBe("next");
          expect(detection?.dockerfile).toBe(".p0code/Dockerfile");
          expect(detection?.generated).toContain("FROM oven/bun:1-alpine");
          expect(detection?.generated).toContain("RUN bun run build");
          expect(detection?.generated).toContain("EXPOSE 3000");
          expect(detection?.generated).toContain('CMD ["bun", "run", "start"]');
        }),
    ).pipe(Effect.runPromise);
  });

  it("asks for a Dockerfile when a Node app has no start script", async () => {
    await withProject(
      { "package.json": JSON.stringify({ scripts: { build: "tsc" } }) },
      (directory) =>
        Effect.gen(function* () {
          expect(yield* detectProject(directory)).toBeNull();
        }),
    ).pipe(Effect.runPromise);
  });

  it("serves a plain static folder from nginx", async () => {
    await withProject({ "index.html": "<h1>Hi</h1>" }, (directory) =>
      Effect.gen(function* () {
        const detection = yield* detectProject(directory);
        expect(detection?.framework).toBe("static");
        expect(detection?.generated).toContain("FROM nginx:alpine");
        expect(detection?.generated).toContain("EXPOSE 80");
      }),
    ).pipe(Effect.runPromise);
  });

  it("returns nothing for a package.json it cannot read", async () => {
    await withProject({ "package.json": "not json" }, (directory) =>
      Effect.gen(function* () {
        expect(yield* detectProject(directory)).toBeNull();
      }),
    ).pipe(Effect.runPromise);
  });
});
