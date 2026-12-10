import { describe, expect, it } from "vite-plus/test";

import { isSshRemoteUrl, userlessScpRemoteHost } from "./sourceControl.ts";

describe("isSshRemoteUrl", () => {
  it.each([
    "git@github.com:owner/repo.git",
    "ssh://git@github.com/owner/repo.git",
    "github.com:owner/repo.git",
  ])("reads %s as SSH", (remoteUrl) => {
    expect(isSshRemoteUrl(remoteUrl)).toBe(true);
  });

  it.each([
    "https://github.com/owner/repo.git",
    "C:/repos/repo",
    "-oProxyCommand=x@github.com:owner/repo.git",
    "ssh.dev.azure.com :v3/Org/MyProject/MyRepo",
    "-oProxyCommand=x@github.com:owner/repo.git",
    "-oProxyCommand=x:owner/repo.git",
    "@github.com:owner/repo.git",
    ".\\dir@github.com:owner/repo",
  ])("does not read %s as SSH", (remoteUrl) => {
    expect(isSshRemoteUrl(remoteUrl)).toBe(false);
    expect(userlessScpRemoteHost(remoteUrl)).toBeNull();
  });
});
