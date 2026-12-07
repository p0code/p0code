// @effect-diagnostics nodeBuiltinImport:off -- Checks both platforms' path rules.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { isInstallSource } from "./plugins.ts";

it("takes absolute paths on POSIX and Windows servers, never relative ones", () => {
  expect(isInstallSource("/home/me/plugin", NodePath.posix)).toBe(true);
  expect(isInstallSource("C:\\Users\\me\\plugin", NodePath.win32)).toBe(true);
  expect(isInstallSource("\\\\server\\share\\plugin.zip", NodePath.win32)).toBe(true);
  expect(isInstallSource("C:\\Users\\me\\plugin", NodePath.posix)).toBe(false);
  for (const path of [NodePath.posix, NodePath.win32]) {
    expect(isInstallSource("plugins\\local", path)).toBe(false);
    expect(isInstallSource("./plugin", path)).toBe(false);
    expect(isInstallSource("owner/repo@v1", path)).toBe(true);
  }
});
