import { assert, describe, it } from "@effect/vitest";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });
});

describe("resolveRelaunchOptions", () => {
  const execPath = "/tmp/.mount_p0codeAbc/p0code";

  it("relaunches the AppImage file instead of its temporary mount", () => {
    assert.deepEqual(
      ElectronApp.resolveRelaunchOptions(
        { args: ["--flag"] },
        { execPath, appImagePath: "/home/u/p0code.AppImage" },
      ),
      { args: ["--flag"], execPath: "/home/u/p0code.AppImage" },
    );
    assert.deepEqual(
      ElectronApp.resolveRelaunchOptions(
        { execPath },
        { execPath, appImagePath: "/home/u/p0code.AppImage" },
      ),
      { execPath: "/home/u/p0code.AppImage" },
    );
  });

  it("keeps the options outside an AppImage or for another executable", () => {
    assert.deepEqual(
      ElectronApp.resolveRelaunchOptions({}, { execPath, appImagePath: undefined }),
      {},
    );
    assert.deepEqual(
      ElectronApp.resolveRelaunchOptions(
        { execPath: "/usr/bin/other" },
        { execPath, appImagePath: "/home/u/p0code.AppImage" },
      ),
      { execPath: "/usr/bin/other" },
    );
  });
});
