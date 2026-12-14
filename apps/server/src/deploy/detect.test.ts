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
          generatedDockerignore: null,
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
          // devDependencies are needed by the build, so production mode only after it.
          const build = detection?.generated?.indexOf("RUN bun run build") ?? -1;
          const production = detection?.generated?.indexOf("ENV NODE_ENV=production") ?? -1;
          expect(build).toBeGreaterThan(-1);
          expect(production).toBeGreaterThan(build);
          expect(detection?.generatedDockerignore).toContain("node_modules");
          expect(detection?.generatedDockerignore).toContain(".env.*");
          expect(detection?.generatedDockerignore).toContain(".p0code");
          // Example env files hold no secrets and builds may read them.
          expect(detection?.generatedDockerignore?.split("\n")).toContain("!**/.env.example");
        }),
    ).pipe(Effect.runPromise);
  });

  it("uses the static folder when a package.json has no start script", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({ scripts: { dev: "vite" } }),
        "index.html": "<h1>Hi</h1>",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.framework).toBe("static");
          expect(detection?.generated).toContain("FROM nginx:alpine");
          expect(detection?.generatedDockerignore).toContain(".npmrc");
          expect(detection?.generatedDockerignore).toContain("package*.json");
          // nginx serves the folder as files, so example env files would be public.
          expect(detection?.generatedDockerignore).not.toContain("!**/.env.example");
        }),
    ).pipe(Effect.runPromise);
  });

  it("keeps src/ in a static site with no build step, since index.html may load it", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({ scripts: { dev: "serve ." } }),
        "index.html": '<script src="/src/app.js"></script>',
        "src/app.js": "console.log('hi')",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.framework).toBe("static");
          expect(detection?.generatedDockerignore?.split("\n")).not.toContain("src");
        }),
    ).pipe(Effect.runPromise);
  });

  it("does not static-serve a project that has a build script", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
        "index.html": "<h1>Hi</h1>",
      },
      (directory) =>
        Effect.gen(function* () {
          expect(yield* detectProject(directory)).toBeNull();
        }),
    ).pipe(Effect.runPromise);
  });

  it("builds a Vite or Create React App site, then serves its output from nginx", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          scripts: { build: "vite build" },
          devDependencies: { vite: "7.0.0" },
        }),
        "pnpm-lock.yaml": "",
        "index.html": "<div id=app></div>",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.framework).toBe("static-build");
          expect(detection?.generated).toContain("RUN pnpm build");
          expect(detection?.generated).toContain(
            "COPY --from=build /app/dist /usr/share/nginx/html",
          );
          expect(detection?.generated).toContain("try_files $uri $uri/ /index.html");
        }),
    ).pipe(Effect.runPromise);
    await withProject(
      {
        "package.json": JSON.stringify({
          scripts: {
            start: "cross-env PORT=4000 react-scripts --openssl-legacy-provider start",
            build: "react-scripts build",
          },
          dependencies: { "react-scripts": "5.0.1" },
        }),
        "public/index.html": "<div id=root></div>",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.generated).toContain("COPY --from=build /app/build ");
        }),
    ).pipe(Effect.runPromise);
  });

  it("keeps a Vite project whose start script runs its own server", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          scripts: { build: "vite build", start: "node server.js" },
          devDependencies: { vite: "7.0.0" },
        }),
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.framework).toBe("node");
          expect(detection?.generated).toContain('CMD ["npm", "run", "start"]');
        }),
    ).pipe(Effect.runPromise);
  });

  it("does not serve a Vite library, which has no page, as a site", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          scripts: { build: "vite build" },
          devDependencies: { vite: "7.0.0" },
        }),
        "src/index.ts": "export const x = 1;",
      },
      (directory) =>
        Effect.gen(function* () {
          expect(yield* detectProject(directory)).toBeNull();
        }),
    ).pipe(Effect.runPromise);
  });

  it("does not serve a server-rendered Vite framework as files", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          scripts: { build: "vite build" },
          devDependencies: { vite: "7.0.0", "@sveltejs/kit": "2.0.0" },
        }),
      },
      (directory) =>
        Effect.gen(function* () {
          expect(yield* detectProject(directory)).toBeNull();
        }),
    ).pipe(Effect.runPromise);
  });

  it("tells a Node app which port to listen on", async () => {
    await withProject(
      { "package.json": JSON.stringify({ scripts: { start: "node server.js" } }) },
      (directory) =>
        Effect.gen(function* () {
          const generated = (yield* detectProject(directory))?.generated;
          expect(generated).toContain("ENV PORT=3000");
          expect(generated).toContain("EXPOSE 3000");
        }),
    ).pipe(Effect.runPromise);
  });

  it("asks for a Dockerfile when a Node app has neither a start script nor static files", async () => {
    await withProject(
      { "package.json": JSON.stringify({ scripts: { build: "tsc" } }) },
      (directory) =>
        Effect.gen(function* () {
          expect(yield* detectProject(directory)).toBeNull();
        }),
    ).pipe(Effect.runPromise);
  });

  it("keeps the project's own .dockerignore patterns in the generated one", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          dependencies: { next: "16.0.0" },
          scripts: { build: "next build", start: "next start" },
        }),
        ".dockerignore": "*.pem\nsecrets/\n",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.generatedDockerignore).toContain("*.pem");
          expect(detection?.generatedDockerignore).toContain("secrets/");
        }),
    ).pipe(Effect.runPromise);
  });

  it("installs with yarn when yarn.lock is present", async () => {
    await withProject(
      {
        "package.json": JSON.stringify({
          dependencies: { next: "16.0.0" },
          scripts: { build: "next build", start: "next start" },
        }),
        "yarn.lock": "",
      },
      (directory) =>
        Effect.gen(function* () {
          const detection = yield* detectProject(directory);
          expect(detection?.generated).toContain(
            "corepack enable && yarn install --frozen-lockfile",
          );
          expect(detection?.generated).toContain('CMD ["yarn", "start"]');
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
