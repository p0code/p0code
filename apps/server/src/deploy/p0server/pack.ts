/**
 * Packs a project folder as the gzipped tar Docker builds from, leaving out what its
 * `.dockerignore` excludes. Docker applies `.dockerignore` only when it reads a folder itself;
 * a tar sent to a remote builder is taken as is, so the filtering happens here.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - the walk needs lstat-style entry types so symlinks are packed, not followed.
import * as NodeFSP from "node:fs/promises";

import * as Tar from "tar";

import { GENERATED_DOCKERIGNORE_HEADER, PROJECT_IGNORE_MARKER } from "../detect.ts";

/**
 * Below p0server's own 2 GiB limit on purpose: the archive is built in memory before it is sent,
 * and a larger one is almost always a build output or dependency folder left in by mistake.
 */
const MAX_CONTEXT_BYTES = 512 * 1024 * 1024;

interface IgnoreRule {
  readonly pattern: RegExp;
  /** `!` rules bring back what earlier rules left out. */
  readonly keep: boolean;
  /** The rule's text before its first wildcard, to tell which folders it can reach into. */
  readonly literal: string;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A `.dockerignore` glob as a regular expression for a whole path, the way Docker reads it. */
const globToRegExp = (glob: string): RegExp => {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? "";
    if (char === "*" && glob[index + 1] === "*") {
      index += 1;
      if (glob[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      let close = index + 1;
      while (close < glob.length && glob[close] !== "]") close += glob[close] === "\\" ? 2 : 1;
      if (close >= glob.length) {
        source += "\\[";
      } else {
        // Passed through as Go's regexp reads it, so `[!x]` is `!` or `x`, as in Docker.
        source += glob.slice(index, close + 1);
        index = close;
      }
    } else if (char === "\\" && index + 1 < glob.length) {
      index += 1;
      source += escapeRegExp(glob[index] ?? "");
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`);
};

/** The pattern as Go's `filepath.Clean` leaves it: `a/./b/../c/` is `a/c`. */
const cleanPath = (pattern: string): string => {
  const rooted = pattern.startsWith("/");
  const parts: string[] = [];
  for (const part of pattern.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    // Above the root, `/..` is the root itself; a relative `..` stays, as in Go, so the
    // pattern can never match inside the folder.
    else if (!rooted) parts.push(part);
  }
  return parts.join("/");
};

/**
 * One `.dockerignore` line as a rule. Docker anchors every pattern at the folder root, keeps `*`
 * and `?` within one path segment, and lets `**` span any number.
 */
export const parseIgnoreLine = (line: string): IgnoreRule | null => {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const keep = trimmed.startsWith("!");
  const glob = cleanPath((keep ? trimmed.slice(1) : trimmed).trim());
  if (glob === "") return null;
  return { pattern: globToRegExp(glob), keep, literal: glob.split(/[*?[\\]/, 1)[0] ?? "" };
};

/**
 * Whether Docker leaves `path` out: the last rule that matches it or a folder it is in decides,
 * so `*` followed by `!src` keeps only `src`.
 */
export const isIgnored = (rules: ReadonlyArray<IgnoreRule>, path: string): boolean => {
  const segments = path.split("/");
  const prefixes = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  let ignored = false;
  for (const rule of rules) {
    if (rule.keep === ignored && prefixes.some((prefix) => rule.pattern.test(prefix))) {
      ignored = !rule.keep;
    }
  }
  return ignored;
};

/**
 * Left out of every upload, ahead of the project's own rules, so a `!` line there can still
 * bring one back. The upload leaves this machine, and a stray `.env` would end up in the image.
 */
const DEFAULT_UPLOAD_IGNORE = [
  "**/.git",
  "**/.env",
  "**/.env.*",
  "!**/.env.example",
  "!**/.env.sample",
  "**/node_modules",
];

/** The rules in order, and the project's own `!` rules, which may reach into ignored folders. */
const readIgnore = async (context: string, dockerfile: string) => {
  const parse = (lines: ReadonlyArray<string>) =>
    lines.flatMap((line) => parseIgnoreLine(line) ?? []);
  const defaults = parse(DEFAULT_UPLOAD_IGNORE);
  // BuildKit prefers `<Dockerfile>.dockerignore` beside the Dockerfile over the root one.
  for (const candidate of [`${dockerfile}.dockerignore`, ".dockerignore"]) {
    const text = await NodeFSP.readFile(`${context}/${candidate}`, "utf8").catch(() => null);
    if (text !== null) {
      const lines = text.split(/\r?\n/);
      // In a file p0code wrote, its own `!` lines only refine its excludes; reaching into every
      // ignored folder for them would walk build output. The project's lines below keep Docker's reach.
      const generated = text.startsWith(GENERATED_DOCKERIGNORE_HEADER);
      const marker = lines.indexOf(PROJECT_IGNORE_MARKER);
      const projectLines = !generated ? lines : marker === -1 ? [] : lines.slice(marker + 1);
      return {
        rules: [...defaults, ...parse(lines)],
        keeps: parse(projectLines).filter((rule) => rule.keep),
      };
    }
  }
  return { rules: defaults, keeps: [] };
};

/** Paths under `context`, relative and with `/`, that the build should see. */
export const contextFiles = async (context: string, dockerfile: string): Promise<string[]> => {
  const { rules, keeps } = await readIgnore(context, dockerfile);
  // An ignored folder is skipped unless a `!` rule could bring back something inside it. A rule
  // that matches anywhere, like `!**/.env.example`, would otherwise walk every node_modules and
  // .git; reaching into those takes a rule that names them.
  const mayKeepInside = (folder: string): boolean => {
    const heavy = /(^|\/)(node_modules|\.git)$/.test(folder);
    return keeps.some(
      (rule) =>
        (!heavy || rule.literal !== "") &&
        (`${folder}/`.startsWith(rule.literal) || rule.literal.startsWith(`${folder}/`)),
    );
  };
  const files: string[] = [];
  const walk = async (relative: string, ignored = false): Promise<void> => {
    const folder = relative === "" ? context : `${context}/${relative}`;
    // A folder the ignore file leaves out is only searched for kept files; one it can't read holds none.
    const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch((error) => {
      if (ignored) return [];
      throw error;
    });
    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        const skipped = isIgnored(rules, path);
        if (!skipped || mayKeepInside(path)) await walk(path, ignored || skipped);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && !isIgnored(rules, path)) {
        files.push(path);
      }
    }
  };
  await walk("");
  // The Dockerfile must be in the upload even when the ignore file leaves its folder out.
  if (!files.includes(dockerfile)) files.push(dockerfile);
  return files.sort();
};

export const packContext = async (context: string, dockerfile: string): Promise<Uint8Array> => {
  const files = await contextFiles(context, dockerfile);
  const chunks: Buffer[] = [];
  let size = 0;
  const stream = Tar.create({ cwd: context, gzip: true, portable: true, follow: false }, files);
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_CONTEXT_BYTES) {
      throw new Error(
        "The project is over 512 MB once packed. Add build outputs and dependency folders to .dockerignore.",
      );
    }
    chunks.push(buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
};
