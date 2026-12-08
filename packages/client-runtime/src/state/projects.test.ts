import { describe, expect, it } from "vite-plus/test";

import {
  inferProjectTitleFromPath,
  isScratchProject,
  resolveProjectPathForDispatch,
} from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("isScratchProject", () => {
  it.each([null, undefined])(
    "recognises a loaded scratch project when its environment offers no available root (%s)",
    (scratchWorkspaceRoot) => {
      const project = { workspaceRoot: "/remote/scratch", isScratch: true as const };

      expect(isScratchProject(project, scratchWorkspaceRoot)).toBe(true);
    },
  );

  it("recognises a legacy migrated scratch project and excludes its subfolders", () => {
    const legacyRoot = "/legacy/.t3/scratch";
    expect(
      isScratchProject({ workspaceRoot: legacyRoot }, "/current/.p0code/scratch", [legacyRoot]),
    ).toBe(true);
    expect(isScratchProject({ workspaceRoot: `${legacyRoot}/` }, null, [legacyRoot])).toBe(true);
    expect(
      isScratchProject(
        { workspaceRoot: `${legacyRoot}/2026-11-24-promoted` },
        "/current/.p0code/scratch",
        [legacyRoot],
      ),
    ).toBe(false);
  });
});
