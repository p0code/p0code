import {
  AuthOrchestrationOperateScope,
  AuthPluginsManageScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { pluginInstallError, validGithubInput } from "./pluginInstall.logic";

describe("plugin install input", () => {
  it("accepts repositories, tagged shorthand and release artifacts, and refuses credentials and non-GitHub URLs", () => {
    for (const value of [
      "p0code/backup",
      "owner/repo@v1",
      "https://github.com/p0code/backup",
      "https://github.com/owner/repo/releases/download/v1/plugin.zip",
    ])
      expect(validGithubInput(value)).toBe(true);
    for (const value of [
      "bad url",
      "http://github.com/a/b",
      "https://user:secret@github.com/a/b",
      "https://evil.test/a/b",
      "https://github.com/a/b?token=secret",
    ])
      expect(validGithubInput(value)).toBe(false);
  });
  it("calls a failed download a failed download, not a bad bundle or URL", () => {
    for (const value of [
      "The plugin bundle download failed. Check the release and retry.",
      "Network failure. Check the server's internet connection and release URL, then retry.",
    ])
      expect(JSON.stringify(pluginInstallError(value))).toContain("Download failed");
  });
  it("replaces internal failures with actionable host copy", () => {
    for (const value of [
      "Bad URL",
      "Checksum mismatch",
      "No manifest.json",
      "Incompatible plugin API",
      "This plugin is built into the server",
      "Network failure",
      "Error: private/path\n at stack",
    ]) {
      expect(pluginInstallError(new Error(value))).toBeDefined();
      expect(JSON.stringify(pluginInstallError(new Error(value)))).not.toContain("private/path");
    }
  });

  it("tells a missing package apart from an API version mismatch", () => {
    const missing = pluginInstallError(
      new Error(
        "Cannot find package '@t3tools/plugin-api' imported from /state/installed-plugins/x/1.0.0/plugin.mjs",
      ),
    );
    expect(JSON.stringify(missing)).toContain("self-contained bundle");
    expect(JSON.stringify(missing)).not.toContain("API version");
    for (const value of [
      "Incompatible plugin API. Update p0code or the plugin.",
      "Installed manifest identity or API version mismatch.",
    ])
      expect(JSON.stringify(pluginInstallError(new Error(value)))).toContain("API version");
  });

  it("explains when plugin management requires owner access", () => {
    const authError = new EnvironmentAuthorizationError({
      message: "The authenticated token is missing required scope: plugins:manage.",
      requiredScope: AuthOrchestrationOperateScope,
      requiredPermission: AuthPluginsManageScope,
    });
    expect(JSON.stringify(pluginInstallError(authError))).toContain("owner access");
    expect(
      JSON.stringify(pluginInstallError("This connection requires plugins:manage.")),
    ).toContain("owner access");
  });
});
