import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import {
  applyRelayUpdate,
  compareReleases,
  finishRelayUpdate,
  isRelease,
  RelayUpdater,
  type RelayUpdaterPaths,
} from "./updater.ts";

/** An installed 1.2.3 relay with app updates set up, in a temporary folder. */
async function installation() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-updater-"));
  const paths: RelayUpdaterPaths = {
    dataDir: NodePath.join(root, "data"),
    statusDir: NodePath.join(root, "status"),
    appDir: NodePath.join(root, "app"),
    unitDir: NodePath.join(root, "units"),
  };
  await Promise.all(Object.values(paths).map((path) => NodeFSP.mkdir(path)));
  await NodeFSP.writeFile(NodePath.join(paths.appDir, "install-debian.sh"), "");
  await NodeFSP.writeFile(NodePath.join(paths.unitDir, "p0code-relay-update.path"), "");
  await NodeFSP.writeFile(NodePath.join(paths.unitDir, "p0code-relay-update.service"), "");
  const setVersion = (version: string) =>
    NodeFSP.writeFile(NodePath.join(paths.appDir, "VERSION"), `${version}\n`);
  await setVersion("1.2.3");
  return {
    paths,
    setVersion,
    request: NodePath.join(paths.dataDir, "update-request.json"),
    updater: (active = true) => new RelayUpdater("1.2.3", paths, async () => active),
    [Symbol.asyncDispose]: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}

it("orders releases like semver and accepts nothing else", () => {
  const ordered = [
    "1.2.3-nightly.20261210.9",
    "1.2.3-nightly.20261210.10",
    "1.2.3",
    "1.2.4-nightly.1",
    "1.10.0",
  ];
  expect(ordered.toReversed().toSorted(compareReleases)).toEqual(ordered);
  for (const bad of ["", "main", "v1.2.3", "1.2", "1.2.3; id", "1.2.3 ", "../1.2.3", "01.2.3"])
    expect(isRelease(bad), bad).toBe(false);
});

it("files one request and reports it through to the installed release", async () => {
  await using relay = await installation();
  const updater = relay.updater();
  const attempt = await updater.request("1.3.0");
  expect(updater.status()).toEqual({ id: attempt.id, state: "pending", target: "1.3.0" });
  await expect(updater.request("1.4.0")).rejects.toMatchObject({ status: 409 });

  await applyRelayUpdate(relay.paths, async (version) => {
    expect(updater.status()?.state).toBe("running");
    await relay.setVersion(version);
  });
  expect(updater.status()).toEqual({ id: attempt.id, state: "done", target: "1.3.0" });
  await expect(NodeFSP.access(relay.request)).rejects.toThrow();
});

it("refuses versions that are not newer releases, and relays without the updater", async () => {
  await using relay = await installation();
  await expect(relay.updater().request("main")).rejects.toMatchObject({ status: 400 });
  await expect(relay.updater().request("1.2.3")).rejects.toMatchObject({ status: 409 });
  await expect(relay.updater().request("1.2.2")).rejects.toMatchObject({ status: 409 });
  await expect(relay.updater(false).request("1.3.0")).rejects.toMatchObject({ status: 501 });
  await NodeFSP.rm(NodePath.join(relay.paths.unitDir, "p0code-relay-update.path"));
  await expect(relay.updater().request("1.3.0")).rejects.toMatchObject({ status: 501 });
  await expect(NodeFSP.access(relay.request)).rejects.toThrow();
});

it("checks the request again as root and never installs an untrusted one", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const install = vi.fn(async () => {});
  for (const write of [
    (path: string) => NodeFSP.writeFile(path, JSON.stringify({ id, version: "1.2.2" })),
    (path: string) => NodeFSP.writeFile(path, JSON.stringify({ id, version: "1.3.0; id" })),
    (path: string) => NodeFSP.writeFile(path, "x".repeat(20_000)),
    (path: string) => NodeFSP.mkdir(path),
    async (path: string) => {
      await NodeFSP.writeFile(`${path}.target`, JSON.stringify({ id, version: "1.3.0" }));
      await NodeFSP.symlink(`${path}.target`, path);
    },
  ]) {
    await using relay = await installation();
    await write(relay.request);
    await applyRelayUpdate(relay.paths, install);
    expect(relay.updater().status()?.state).toBe("failed");
    // Left in place, the request would start the updater again and again.
    await expect(NodeFSP.lstat(relay.request)).rejects.toThrow();
  }
  expect(install).not.toHaveBeenCalled();
});

it("reports installers that fail, install something else, or are killed", async () => {
  await using relay = await installation();
  const updater = relay.updater();
  await updater.request("1.3.0");
  await applyRelayUpdate(relay.paths, async () => {
    throw new Error("secret detail");
  });
  expect(updater.status()).toMatchObject({
    state: "failed",
    error: expect.stringContaining("journalctl"),
  });
  expect(updater.status()?.error).not.toContain("secret");

  await updater.request("1.3.0");
  await applyRelayUpdate(relay.paths, async () => {});
  expect(updater.status()?.state).toBe("failed");

  const killed = await updater.request("1.3.0");
  finishRelayUpdate(relay.paths, "timeout");
  expect(updater.status()).toMatchObject({ id: killed.id, state: "failed" });
  await expect(NodeFSP.access(relay.request)).rejects.toThrow();
});
