import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";
import { ComposeRelayUpdater } from "./updater.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const repo = NodePath.resolve(import.meta.dirname, "../../..");
const IMAGE = "ghcr.io/p0code/p0code-relay";

/** Stands in for Docker: `running` holds the image tag of the relay, `calls` what was asked. */
const FAKE_DOCKER = `#!/bin/bash
root=ROOT
saved=$(sed -n 's/^RELAY_VERSION=//p' "$root/relay/.env" | tail -n 1)
version=\${RELAY_VERSION:-$saved}
echo "$version $*" >>"$root/calls"
case "$*" in
  "ps -q "*) echo abc123 ;;
  "inspect "*) echo "${IMAGE}:$(cat "$root/running")|$root/relay/docker-compose.yaml" ;;
  *" config --images") echo haproxy:3.2-alpine; echo "${IMAGE}:$version" ;;
  *" pull relay") [ ! -e "$root/pull-fails" ] ;;
  *" up -d "*) echo "$version" >"$root/running"; [ "$(cat "$root/broken")" != "$version" ] ;;
  *" cat /app/VERSION") sed 's/^v//' "$root/running" ;;
  *" logs "*|*" test -f "*) ;;
  *) exit 9 ;;
esac
`;

/** The real host helper with its fixed root paths moved into a temporary folder. */
async function composeHost() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "relay-compose-")),
  );
  const at = (...parts: string[]) => NodePath.join(root, ...parts);
  const paths = {
    dataDir: at("state/shared/requests"),
    statusDir: at("state/shared/status"),
    appDir: at("app"),
  };
  for (const folder of [paths.dataDir, paths.statusDir, at("bin"), at("relay"), at("units")])
    await NodeFSP.mkdir(folder, { recursive: true });
  const executable = (name: string, text: string) =>
    NodeFSP.writeFile(at("bin", name), text, { mode: 0o755 });
  await executable("docker", FAKE_DOCKER.replace("ROOT", root));
  await executable("id", "#!/bin/sh\necho 0\n");
  await executable("uname", "#!/bin/sh\necho Linux\n");
  await executable("systemctl", `#!/bin/sh\necho "systemctl $*" >>"${root}/calls"\n`);
  await executable("curl", `#!/bin/sh\ncp "${root}/official.yaml" "$6"\n`);

  const compose = await NodeFSP.readFile(NodePath.join(repo, "docs/relay/docker-compose.yaml"));
  await NodeFSP.writeFile(at("official.yaml"), compose);
  await NodeFSP.writeFile(at("relay/docker-compose.yaml"), compose, { mode: 0o600 });
  // No newline at the end, as an editor may leave it.
  await NodeFSP.writeFile(at("relay/.env"), "RELAY_VERSION=v1.2.3\nRELAY_HOST=relay.test", {
    mode: 0o600,
  });
  await NodeFSP.writeFile(at("running"), "v1.2.3\n");
  await NodeFSP.writeFile(at("broken"), "");
  await NodeFSP.writeFile(at("calls"), "");

  const source = await NodeFSP.readFile(
    NodePath.join(repo, "docs/relay/compose-updater.sh"),
    "utf8",
  );
  await NodeFSP.writeFile(
    at("helper.sh"),
    source
      .replace("export PATH=", `export PATH=${at("bin")}:`)
      .replace("STATE=/var/lib/p0code-relay-compose", `STATE=${at("state")}`)
      .replace("UNITS=/etc/systemd/system", `UNITS=${at("units")}`),
  );
  const read = async (...parts: string[]) =>
    (await NodeFSP.readFile(at(...parts), "utf8")).trimEnd();
  return {
    at,
    read,
    write: (path: string, text: string) => NodeFSP.writeFile(at(path), text),
    request: at("state/shared/requests/update-request.json"),
    updater: new ComposeRelayUpdater("1.2.3", paths),
    helper: (command: string, env: NodeJS.ProcessEnv = {}) =>
      execFile("/bin/bash", [at("helper.sh"), command], {
        cwd: at("relay"),
        env: { HOME: root, ...env },
      }),
    exists: (path: string) =>
      NodeFSP.lstat(path).then(
        () => true,
        () => false,
      ),
    [Symbol.asyncDispose]: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}

it("updates an enabled Compose relay to the requested release and keeps its settings", async () => {
  await using host = await composeHost();
  await expect(host.updater.request("1.3.0")).rejects.toMatchObject({ status: 501 });
  await host.helper("enable");
  expect(await host.read("relay/.env")).toContain(`RELAY_UPDATER_DIR=${host.at("state/shared")}`);

  const attempt = await host.updater.request("1.3.0");
  await host.helper("apply");
  expect(host.updater.status()).toEqual({ id: attempt.id, state: "done", target: "1.3.0" });
  expect(await host.read("running")).toBe("v1.3.0");
  expect((await host.read("relay/.env")).split("\n").toSorted()).toEqual([
    "RELAY_HOST=relay.test",
    `RELAY_UPDATER_DIR=${host.at("state/shared")}`,
    "RELAY_VERSION=v1.3.0",
  ]);
  expect((await NodeFSP.stat(host.at("relay/.env"))).mode & 0o777).toBe(0o600);
  expect(await host.exists(host.request)).toBe(false);

  await host.helper("disable");
  expect(await host.read("relay/.env")).not.toContain("RELAY_UPDATER_DIR");
  expect(await host.read("running")).toBe("v1.3.0");
  await expect(host.updater.request("1.4.0")).rejects.toMatchObject({ status: 501 });
});

it("goes back to the old release when the new one is unhealthy or the update is killed", async () => {
  await using host = await composeHost();
  await host.helper("enable");
  await host.write("broken", "v1.3.0");
  await host.updater.request("1.3.0");
  await host.helper("apply");
  expect(host.updater.status()).toMatchObject({
    state: "failed",
    error: expect.stringContaining("went back to 1.2.3"),
  });
  expect(await host.read("running")).toBe("v1.2.3");
  expect(await host.read("relay/.env")).toContain("RELAY_VERSION=v1.2.3");

  // Killed after the new container started: only the status and the request are left.
  const killed = await host.updater.request("1.4.0");
  await host.write("running", "v1.4.0\n");
  await host.write(
    "state/shared/status/status.json",
    JSON.stringify({ id: killed.id, state: "running", target: "1.4.0" }),
  );
  await host.helper("finish", { SERVICE_RESULT: "timeout" });
  expect(host.updater.status()).toMatchObject({ id: killed.id, state: "failed" });
  expect(await host.read("running")).toBe("v1.2.3");
  expect(await host.exists(host.request)).toBe(false);

  await host.write("pull-fails", "");
  await host.updater.request("1.3.0");
  await host.helper("apply");
  expect(host.updater.status()?.error).toContain("could not be downloaded");
  expect(await host.read("running")).toBe("v1.2.3");
});

it("never acts on an untrusted request or a changed installation", async () => {
  await using host = await composeHost();
  await host.helper("enable");
  const id = "00000000-0000-4000-8000-000000000000";
  const ask = (version: string) => NodeFSP.writeFile(host.request, JSON.stringify({ id, version }));
  const compose = await host.read("official.yaml");
  await host.write("calls", "");
  for (const prepare of [
    () => ask("1.2.2"),
    () => ask("1.2.3"),
    () => ask("1.2.3-nightly.20261210.10"),
    () => ask("latest"),
    () => ask("1.3.0 --privileged"),
    () => ask("1.3.0\n"),
    () => NodeFSP.writeFile(host.request, JSON.stringify({ id, version: "1.3.0", image: "x" })),
    () => NodeFSP.writeFile(host.request, "x".repeat(20_000)),
    () => NodeFSP.mkdir(host.request),
    async () => {
      await NodeFSP.writeFile(host.at("target"), JSON.stringify({ id, version: "1.3.0" }));
      await NodeFSP.symlink(host.at("target"), host.request);
    },
    async () => {
      await ask("1.3.0");
      await host.write("running", "v9.0.0\n");
    },
    async () => {
      await host.write("running", "v1.2.3\n");
      await ask("1.3.0");
      await host.write("relay/docker-compose.yaml", `${compose}\n# edited\n`);
    },
  ]) {
    await prepare();
    await host.helper("apply");
    expect(host.updater.status()?.state).toBe("failed");
    // Left in place, the request would start the updater again and again.
    expect(await host.exists(host.request)).toBe(false);
  }
  expect(await host.read("calls")).not.toMatch(/ (pull|up) /);
});

it("only turns on for an unmodified Compose relay pinned to an official release", async () => {
  await using host = await composeHost();
  const refuses = (message: string) =>
    expect(host.helper("enable")).rejects.toMatchObject({
      stderr: expect.stringContaining(message),
    });
  await host.write("relay/.env", "RELAY_VERSION=latest\n");
  await refuses("Pin an official release");
  await host.write("relay/.env", "RELAY_VERSION=v1.2.4\n");
  await refuses("running relay does not match");
  await host.write("relay/.env", "RELAY_VERSION=v1.2.3\n");
  await NodeFSP.chmod(host.at("relay/.env"), 0o666);
  await refuses("Other users can change");
  await NodeFSP.chmod(host.at("relay/.env"), 0o600);
  await NodeFSP.appendFile(host.at("relay/docker-compose.yaml"), "# edited\n");
  await refuses("is not the one from v1.2.3");
  expect(await NodeFSP.readdir(host.at("units"))).toEqual([]);
  expect(await host.read("calls")).not.toMatch(/ up /);
});
