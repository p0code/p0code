/**
 * What a project's folder looks like to a container build, and the Dockerfile p0code writes when
 * there is none. Detection only reads files; the generated Dockerfile is written by the caller so
 * a deploy can show the folder it came from.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** The generated file lives in its own folder so it never shadows a Dockerfile the person wrote. */
export const GENERATED_DOCKERFILE_DIR = ".p0code";
const GENERATED_DOCKERFILE_NAME = "Dockerfile";
export const GENERATED_DOCKERIGNORE_NAME = "Dockerfile.dockerignore";

export type ProjectFramework = "dockerfile" | "next" | "node" | "static";

export interface ProjectBuild {
  readonly framework: ProjectFramework;
  /** The Dockerfile to build with, relative to the build folder. */
  readonly dockerfile: string;
  /** The file to write first, with its contents; null when the folder already has one. */
  readonly generated: string | null;
  /** An ignore file beside the generated Dockerfile, with its contents; null with no Dockerfile. */
  readonly generatedDockerignore: string | null;
}

const PackageJson = Schema.Struct({
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodePackageJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageJson));

const DOCKERFILE = "Dockerfile";
const LOCKFILES = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"];

interface Toolchain {
  readonly image: string;
  readonly install: string;
  /** Runs a package.json script, e.g. `npm run`. */
  readonly run: string;
  /** Runs a package's binary, e.g. `npx`. */
  readonly exec: string;
}

/** The image and commands that match the project's lockfile; npm handles anything else. */
const toolchain = (lockfiles: ReadonlySet<string>): Toolchain => {
  if (lockfiles.has("bun.lock") || lockfiles.has("bun.lockb")) {
    return {
      image: "oven/bun:1-alpine",
      install: "bun install --frozen-lockfile",
      run: "bun run",
      exec: "bunx",
    };
  }
  if (lockfiles.has("pnpm-lock.yaml")) {
    return {
      image: "node:22-alpine",
      install: "corepack enable && pnpm install --frozen-lockfile",
      run: "pnpm",
      exec: "pnpm exec",
    };
  }
  if (lockfiles.has("yarn.lock")) {
    return {
      image: "node:22-alpine",
      install: "corepack enable && yarn install --frozen-lockfile",
      run: "yarn",
      exec: "yarn",
    };
  }
  return {
    image: "node:22-alpine",
    install: lockfiles.has("package-lock.json") ? "npm ci" : "npm install",
    run: "npm run",
    exec: "npx",
  };
};

const nodeDockerfile = (input: {
  readonly toolchain: Toolchain;
  readonly copies: ReadonlyArray<string>;
  readonly hasBuild: boolean;
  readonly start: string;
  readonly port: number;
}): string =>
  [
    "# Written by p0code for this deploy; edit or delete it as you like.",
    `FROM ${input.toolchain.image}`,
    "WORKDIR /app",
    `COPY ${input.copies.join(" ")} ./`,
    `RUN ${input.toolchain.install}`,
    "COPY . .",
    ...(input.hasBuild ? [`RUN ${input.toolchain.run} build`] : []),
    // After the build, so devDependencies the build needs are still installed.
    "ENV NODE_ENV=production",
    `EXPOSE ${input.port}`,
    `CMD [${input.start
      .split(" ")
      .map((part) => JSON.stringify(part))
      .join(", ")}]`,
    "",
  ].join("\n");

/** BuildKit reads this beside the Dockerfile, so host files never shadow the image's. */
const generatedDockerignore = (rootIgnore: string | null): string =>
  [
    ".git",
    ".env",
    ".env.*",
    "node_modules",
    ".next",
    ".p0code",
    ...(rootIgnore === null || rootIgnore.trim().length === 0
      ? []
      : ["", "# Patterns from the project's .dockerignore:", rootIgnore.trimEnd()]),
    "",
  ].join("\n");

const staticDockerfile = (): string =>
  [
    "# Written by p0code for this deploy; edit or delete it as you like.",
    "FROM nginx:alpine",
    "COPY . /usr/share/nginx/html",
    "EXPOSE 80",
    "",
  ].join("\n");

const exists = (fs: FileSystem.FileSystem, target: string) =>
  fs.exists(target).pipe(Effect.orElseSucceed(() => false));

/**
 * The build a folder supports: an existing Dockerfile first, then Next.js, a Node app with a
 * start script, then a plain static folder. Null when none applies, so the deploy can say what to
 * add instead of guessing.
 */
export const detectProject = Effect.fn("detectProject")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const at = (name: string) => path.join(directory, name);

  if (yield* exists(fs, at(DOCKERFILE))) {
    return {
      framework: "dockerfile",
      dockerfile: DOCKERFILE,
      generated: null,
      generatedDockerignore: null,
    } satisfies ProjectBuild;
  }

  const generated: ProjectBuild["dockerfile"] = path.join(
    GENERATED_DOCKERFILE_DIR,
    GENERATED_DOCKERFILE_NAME,
  );
  const rootIgnorePath = at(".dockerignore");
  const rootIgnore = (yield* exists(fs, rootIgnorePath))
    ? yield* fs.readFileString(rootIgnorePath)
    : null;
  const packageJsonPath = at("package.json");
  if (yield* exists(fs, packageJsonPath)) {
    const raw = yield* fs.readFileString(packageJsonPath);
    const packageJson = Option.getOrNull(decodePackageJson(raw));
    if (packageJson === null) return null;
    const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies };
    const hasBuild = packageJson.scripts?.build !== undefined;
    const lockfiles = new Set(
      (yield* Effect.forEach(LOCKFILES, (name) =>
        exists(fs, at(name)).pipe(Effect.map((found) => (found ? name : null))),
      )).filter((name): name is string => name !== null),
    );
    const framework = dependencies.next === undefined ? "node" : "next";
    // Without a start script a Node image would build and then exit; a static folder may still work.
    if (framework !== "node" || packageJson.scripts?.start !== undefined) {
      const tools = toolchain(lockfiles);
      const start =
        packageJson.scripts?.start === undefined
          ? `${tools.exec} next start`
          : `${tools.run} start`;
      return {
        framework,
        dockerfile: generated,
        generated: nodeDockerfile({
          toolchain: tools,
          copies: ["package.json", ...lockfiles].filter(
            (name, index, all) => all.indexOf(name) === index,
          ),
          hasBuild,
          start,
          port: 3000,
        }),
        generatedDockerignore: generatedDockerignore(rootIgnore),
      } satisfies ProjectBuild;
    }
  }

  if (yield* exists(fs, at("index.html"))) {
    return {
      framework: "static",
      dockerfile: generated,
      generated: staticDockerfile(),
      generatedDockerignore: generatedDockerignore(rootIgnore),
    } satisfies ProjectBuild;
  }

  return null;
});
