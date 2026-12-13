/**
 * Packs a project folder as the gzipped tar Docker builds from, leaving out what its
 * `.dockerignore` excludes. Docker applies `.dockerignore` only when it reads a folder itself;
 * a tar sent to a remote builder is taken as is, so the filtering happens here.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - the walk needs lstat-style entry types so symlinks are packed, not followed.
import * as NodeFSP from "node:fs/promises";

import ignore, { type Ignore } from "ignore";
import * as Tar from "tar";

/** Larger uploads are almost always a build output or dependency folder left in by mistake. */
const MAX_CONTEXT_BYTES = 512 * 1024 * 1024;

/**
 * A `.dockerignore` pattern in `ignore`'s (gitignore) terms. Docker anchors every pattern at the
 * folder root, where gitignore matches a bare name at any depth.
 */
export const toGitignorePattern = (line: string): string | null => {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const negated = trimmed.startsWith("!");
  const pattern = (negated ? trimmed.slice(1) : trimmed).trim().replace(/^(\.\/|\/)+/, "");
  if (pattern === "") return null;
  const anchored = pattern.startsWith("**/") ? pattern : `/${pattern}`;
  return negated ? `!${anchored}` : anchored;
};

const readIgnore = async (context: string, dockerfile: string): Promise<Ignore> => {
  // BuildKit prefers `<Dockerfile>.dockerignore` beside the Dockerfile over the root one.
  for (const candidate of [`${dockerfile}.dockerignore`, ".dockerignore"]) {
    const text = await NodeFSP.readFile(`${context}/${candidate}`, "utf8").catch(() => null);
    if (text !== null) {
      return ignore().add(text.split(/\r?\n/).flatMap((line) => toGitignorePattern(line) ?? []));
    }
  }
  return ignore();
};

/** Paths under `context`, relative and with `/`, that the build should see. */
export const contextFiles = async (context: string, dockerfile: string): Promise<string[]> => {
  const ignored = await readIgnore(context, dockerfile);
  const files: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await NodeFSP.readdir(relative === "" ? context : `${context}/${relative}`, {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!ignored.ignores(`${path}/`)) await walk(path);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && !ignored.ignores(path)) {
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
