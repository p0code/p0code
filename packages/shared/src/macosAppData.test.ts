import { describe, expect, it } from "vite-plus/test";

import {
  isMacosAppDataPath,
  shouldSkipMacosAppDataDirectory,
  walkerCrossesMacosAppData,
} from "./macosAppData.ts";

const home = "/Users/howard";

describe("macOS app data paths", () => {
  it("covers the home Library and Trash but not their neighbours", () => {
    for (const protectedPath of [
      `${home}/Library`,
      `${home}/Library/Containers/com.apple.Safari/Data`,
      `${home}/Library/Group Containers/group.example.app`,
      `${home}/Library/Mail`,
      `${home}/.Trash/old-file`,
      `${home}/library/containers`,
    ]) {
      expect(isMacosAppDataPath(protectedPath, home, "darwin"), protectedPath).toBe(true);
    }
    for (const otherPath of [
      `${home}/Documents`,
      `${home}/Library2/file`,
      `/Users/howard2/Library`,
      "/Library/Application Support",
    ]) {
      expect(isMacosAppDataPath(otherPath, home, "darwin"), otherPath).toBe(false);
    }
  });

  it("only protects these locations on macOS", () => {
    expect(isMacosAppDataPath(`${home}/Library`, home, "linux")).toBe(false);
    expect(walkerCrossesMacosAppData(home, home, "win32")).toBe(false);
  });

  it("knows which roots can reach the protected locations", () => {
    for (const root of [home, "/Users", "/", `${home}/`]) {
      expect(walkerCrossesMacosAppData(root, home, "darwin"), root).toBe(true);
    }
    for (const root of [`${home}/Documents`, `${home}/Library`, "/Users/howard2"]) {
      expect(walkerCrossesMacosAppData(root, home, "darwin"), root).toBe(false);
    }
  });

  it("skips the protected folders only when the walk starts above them", () => {
    const walk = (root: string, directory: string) =>
      shouldSkipMacosAppDataDirectory({ directory, root, homeDirectory: home, platform: "darwin" });

    expect(walk(home, `${home}/Library`)).toBe(true);
    expect(walk(home, `${home}/Library/Containers/com.apple.Safari`)).toBe(true);
    expect(walk("/Users", `${home}/.Trash`)).toBe(true);
    expect(walk(home, `${home}/Documents`)).toBe(false);
    expect(walk(`${home}/Documents`, `${home}/Library`)).toBe(false);
    // A project the user put inside the Library walks its own subtree normally.
    expect(walk(`${home}/Library/Application Support/app`, `${home}/Library/Containers`)).toBe(
      false,
    );
  });
});
