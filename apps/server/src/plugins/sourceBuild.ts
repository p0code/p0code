// @effect-diagnostics nodeBuiltinImport:off -- Promise-based build steps for the promise-based installer.
// @effect-diagnostics processEnv:off -- Child tools inherit the server's PATH and git credentials.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import type { Bundle } from "./installSources.ts";

/**
 * Turns a plugin source folder into the `manifest.json` + `plugin.mjs` pair the installer takes.
 *
 * Plugins depend on p0code's unpublished packages (`workspace:*`), so they build inside a p0code
 * checkout kept under the state dir. Dependency install scripts never run, and no plugin code runs
 * before the user consents, so the manifest must ship as a file.
 */
const P0CODE_REPOSITORY = "https://github.com/p0code/p0code";
const ESBUILD = "esbuild@0.25.12";
const MOUNT = NodePath.join("plugins", "_sideload");
const STEP_TIMEOUT_MS = 10 * 60_000;

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export type Run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string },
) => Promise<string>;

const run: Run = async (command, args, options) => {
  try {
    const result = await execFile(command, [...args], {
      cwd: options.cwd,
      // A build runs unattended: git fails instead of waiting on a password prompt or dialog.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "echo",
        SSH_ASKPASS: "echo",
        GCM_INTERACTIVE: "never",
        CI: "true",
      },
      timeout: STEP_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (failure.code === "ENOENT")
      throw new Error(`Source build failed: \`${command}\` is not installed on the server.`, {
        cause: error,
      });
    const output = `${failure.stderr ?? ""}\n${failure.stdout ?? ""}`.trim().slice(-1500);
    throw new Error(`Source build failed in \`${command} ${args[0] ?? ""}\`: ${output}`, {
      cause: error,
    });
  }
};

/**
 * Only what pnpm and the bundler read: root files, every package.json, and the shared packages.
 * The whole repository is hundreds of megabytes.
 */
const SPARSE_PATHS = [
  "/*",
  "!/*/",
  "**/package.json",
  "/packages/",
  "/patches/",
  "/plugins/",
  "!/.repos/",
];

/**
 * The checkout plugins build in: a clone under the state dir, refreshed before each build, of
 * p0code's `main`, or of the committed HEAD of the checkout `P0_PLUGIN_TOOLCHAIN` names. The build
 * installs packages and rewrites the lockfile, so it never runs in the user's own checkout.
 */
const toolchain = async (stateDir: string, exec: Run) => {
  const override = process.env.P0_PLUGIN_TOOLCHAIN?.trim();
  const repository = override
    ? NodeURL.pathToFileURL(NodePath.resolve(override)).href
    : P0CODE_REPOSITORY;
  const dir = NodePath.join(stateDir, "plugin-toolchain");
  // Written last, so an interrupted first clone starts over instead of being reused.
  const ready = NodePath.join(dir, ".git", "p0-ready");
  if ((await NodeFSP.readFile(ready, "utf8").catch(() => null)) !== repository) {
    await NodeFSP.rm(dir, { recursive: true, force: true });
    await exec(
      "git",
      ["clone", "--depth", "1", "--filter=blob:none", "--no-checkout", repository, dir],
      { cwd: stateDir },
    );
    await exec("git", ["sparse-checkout", "set", "--no-cone", ...SPARSE_PATHS], { cwd: dir });
  }
  await exec("git", ["fetch", "--depth", "1", "origin", override ? "HEAD" : "main"], { cwd: dir });
  await exec("git", ["reset", "--hard", "FETCH_HEAD"], { cwd: dir });
  // Drop what the previous build installed, so one plugin's packages never reach the next.
  await exec("git", ["clean", "-ffdxq"], { cwd: dir });
  // The server depends on the bundled plugins, which are submodules; pnpm needs them present.
  await exec("git", ["submodule", "update", "--init", "--depth", "1", "plugins"], { cwd: dir });
  await NodeFSP.writeFile(ready, repository);
  return dir;
};

/** Where a plugin package starts: its `exports`/`main`, else `src/index.ts`. */
export const sourceEntry = (packageJson: unknown): string => {
  const pick = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    return pick(record["."]) ?? pick(record.import) ?? pick(record.default);
  };
  const metadata = (typeof packageJson === "object" ? packageJson : null) as Record<
    string,
    unknown
  > | null;
  const entry = pick(metadata?.exports) ?? pick(metadata?.main) ?? "src/index.ts";
  const normalized = NodePath.posix.normalize(entry);
  if (NodePath.posix.isAbsolute(normalized) || normalized.startsWith(".."))
    throw new Error("Source build failed: the package entry points outside the plugin folder.");
  return `./${normalized}`;
};

/**
 * What pnpm installs: the plugin and, named one by one, each workspace package it depends on.
 * `./plugins/_sideload...` alone leaves those packages without their own dependencies.
 */
export const installFilters = (packageJson: unknown): ReadonlyArray<string> => {
  const metadata = packageJson as Record<string, Record<string, unknown> | undefined> | null;
  const workspace = Object.entries({
    ...metadata?.dependencies,
    ...metadata?.devDependencies,
  }).flatMap(([name, range]) =>
    /^[@\w][\w./@-]*$/.test(name) && String(range).startsWith("workspace:") ? [name] : [],
  );
  return [`./${MOUNT}...`, ...workspace.map((name) => `${name}...`)].flatMap((filter) => [
    "--filter",
    filter,
  ]);
};

/** Plugin packages export the plugin by name; the installer wants it as the default export. */
const wrapper = (entry: string) => `import * as source from ${JSON.stringify(entry)};
const isPlugin = (value) =>
  typeof value === "object" && value !== null && "manifest" in value && "start" in value;
const plugin = isPlugin(source.default) ? source.default : Object.values(source).find(isPlugin);
if (!plugin) throw new Error("The package exports no plugin.");
export default plugin;
`;

/** Dependencies and history are not copied, nor files that would reconfigure pnpm. */
const SKIPPED = /^(node_modules|\.git|\.npmrc|\.pnpmfile\..*|\.yarnrc.*|pnpm-workspace\.yaml)$/;

/** A symlink in the plugin could make the build read or overwrite files anywhere on the host. */
export const copySource = (from: string, to: string) =>
  NodeFSP.cp(from, to, {
    recursive: true,
    filter: async (path) => {
      if (path === from) return true;
      if (SKIPPED.test(NodePath.basename(path))) return false;
      if ((await NodeFSP.lstat(path)).isSymbolicLink())
        throw new Error(
          `Source build failed: the plugin contains a symlink (${NodePath.relative(from, path)}).`,
        );
      return true;
    },
  });

// One toolchain, one mount folder: builds take turns without holding up other plugin actions.
let queue: Promise<unknown> = Promise.resolve();
const takeTurn = <A>(task: () => Promise<A>): Promise<A> => {
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
};

export const buildFromSource = (
  sourceDir: string,
  stateDir: string,
  exec: Run = run,
): Promise<Bundle> => takeTurn(() => build(sourceDir, stateDir, exec));

const build = async (sourceDir: string, stateDir: string, exec: Run): Promise<Bundle> => {
  let packageJson: unknown;
  try {
    packageJson = JSON.parse(
      await NodeFSP.readFile(NodePath.join(sourceDir, "package.json"), "utf8"),
    );
  } catch {
    throw new Error(
      "No plugin bundle or source. Choose a folder with manifest.json and plugin.mjs, or with a package.json.",
    );
  }
  const entry = sourceEntry(packageJson);
  // Reading the manifest out of the bundle would run plugin code before the user consents.
  const manifest = await NodeFSP.readFile(NodePath.join(sourceDir, "manifest.json"), "utf8").catch(
    () => {
      throw new Error(
        "Source build failed: add a manifest.json next to the plugin's package.json. It is read before any plugin code runs.",
      );
    },
  );
  const root = await toolchain(stateDir, exec);
  const mount = NodePath.join(root, MOUNT);
  const out = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-plugin-"));
  try {
    await NodeFSP.rm(mount, { recursive: true, force: true });
    // A linked source folder would be copied as a link, unchecked.
    await copySource(await NodeFSP.realpath(sourceDir), mount);
    await exec(
      "pnpm",
      ["install", ...installFilters(packageJson), "--ignore-scripts", "--no-frozen-lockfile"],
      { cwd: root },
    );
    await NodeFSP.writeFile(NodePath.join(mount, ".p0-entry.mjs"), wrapper(entry));
    const bundle = NodePath.join(out, "plugin.mjs");
    await exec(
      "pnpm",
      [
        "dlx",
        ESBUILD,
        `./${NodePath.join(MOUNT, ".p0-entry.mjs")}`,
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--target=node22",
        // CommonJS dependencies inlined into ESM still call require for Node built-ins.
        `--banner:js=import { createRequire as __p0Require } from "node:module"; const require = __p0Require(import.meta.url);`,
        `--outfile=${bundle}`,
      ],
      // From the toolchain root, so pnpm never reads configuration from the plugin's folder.
      { cwd: root },
    );
    return { code: await NodeFSP.readFile(bundle), manifest };
  } finally {
    await NodeFSP.rm(mount, { recursive: true, force: true });
    await NodeFSP.rm(out, { recursive: true, force: true });
  }
};

/** `owner/repo[@ref]` or a repository URL; release and asset URLs are never built from source. */
export const parseRepositorySource = (source: string) => {
  const match =
    /^(?:https:\/\/github\.com\/)?([\w-][\w.-]*)\/([\w-][\w.-]*?)(?:\.git)?\/?(?:[@#]([\w./-]+))?$/.exec(
      source,
    );
  if (!match || match[3]?.startsWith("-")) return null;
  return { url: `https://github.com/${match[1]}/${match[2]}`, ref: match[3] };
};

/** Clones with the server's own git credentials, so private repositories work. */
export const buildFromRepository = async (
  repository: { readonly url: string; readonly ref: string | undefined },
  stateDir: string,
  exec: Run = run,
): Promise<Bundle> => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-plugin-src-"));
  try {
    await exec(
      "git",
      [
        "clone",
        "--depth",
        "1",
        ...(repository.ref ? ["--branch", repository.ref] : []),
        repository.url,
        dir,
      ],
      { cwd: stateDir },
    );
    return await buildFromSource(dir, stateDir, exec);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
};
