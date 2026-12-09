import { describe, expect, it } from "vite-plus/test";

import { browsesAttachments } from "./claudeAttachmentGuard.ts";

const dir = "/home/u/.p0code/userdata/attachments";
const file = `${dir}/fec37e16-d376-40d4-9434-8afc629d03d9-bb648a5e-8037-4d68-9223-37066ef049d5.png`;
const check = (tool: string, input: object) => browsesAttachments(dir, tool, input);

describe("browsesAttachments", () => {
  it("allows opening a file named in full", () => {
    expect(check("Read", { file_path: file })).toBe(false);
    expect(check("Grep", { path: file, pattern: "x" })).toBe(false);
    expect(check("Bash", { command: `file ${file} && cp "${file}" /tmp/a.png` })).toBe(false);
  });

  it("refuses listing or searching the folder", () => {
    expect(check("Read", { file_path: dir })).toBe(true);
    expect(check("Glob", { pattern: "*.png", path: dir })).toBe(true);
    expect(check("Glob", { pattern: `${dir}/*` })).toBe(true);
    expect(check("Grep", { path: dir, pattern: "x" })).toBe(true);
    expect(check("Bash", { command: `ls -la ${dir} | tail -20` })).toBe(true);
    expect(check("Bash", { command: "ls ~/.p0code/userdata/attachments/" })).toBe(true);
    expect(check("Bash", { command: `ls ${dir}/fec37e16-d376-40d4-9434-8afc629d03d9-*` })).toBe(
      true,
    );
    expect(check("Bash", { command: `ls ${file} ${dir}` })).toBe(true);
  });

  it("leaves other work alone", () => {
    expect(check("Bash", { command: "ls src/attachments && grep -r userdata/attachments ." })).toBe(
      false,
    );
    expect(check("Grep", { path: "/home/u/repo", pattern: dir })).toBe(false);
    expect(check("Read", { file_path: "/home/u/repo/a.ts" })).toBe(false);
  });
});
