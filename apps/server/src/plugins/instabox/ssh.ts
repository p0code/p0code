import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { PluginError } from "@t3tools/plugin-api";
import { output } from "../../sandboxes/output.ts";
import { containerId, fail, remoteName, type Config, type Lease } from "./model.ts";

export type Ssh = (
  args: ReadonlyArray<string>,
  stdin?: string,
) => Effect.Effect<
  {
    stdout: string;
    stderr: string;
    exitCode: number;
    truncated: boolean;
  },
  PluginError
>;

export function openSsh(spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]): Ssh {
  const env = HostProcess.Environment.defaultValue();
  return Effect.fn("instabox.ssh")(
    function* (args: ReadonlyArray<string>, stdin?: string) {
      const child = yield* spawner.spawn(
        ChildProcess.make("ssh", args, {
          env: {
            PATH: env.PATH,
            HOME: env.HOME,
            USERPROFILE: env.USERPROFILE,
            SystemRoot: env.SystemRoot,
            SSH_AUTH_SOCK: env.SSH_AUTH_SOCK,
          },
          extendEnv: false,
          forceKillAfter: "1 second",
          stdin: stdin === undefined ? "ignore" : Stream.make(Buffer.from(stdin)),
        }),
      );
      const [stdout, stderr, exit] = yield* Effect.all(
        [output(child.stdout), output(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        exitCode: Number(exit),
        truncated: stdout.truncated || stderr.truncated,
      };
    },
    Effect.scoped,
    Effect.timeout("32 seconds"),
    Effect.mapError(() =>
      fail("SSH failed or timed out. Check the configured host and box status."),
    ),
  );
}

const validId = Schema.is(containerId);
export function ssh(config: NonNullable<Config["ssh"]>, run: Ssh) {
  // OpenSSH passes its final argument through the login shell. Only fixed flags, generated
  // names, validated IDs and allowlisted images belong there. Scripts always travel over stdin.
  const docker = (command: string, stdin?: string) =>
    run(
      [
        "-T",
        "-a",
        "-x",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oClearAllForwardings=yes",
        "-oControlPath=none",
        "-oConnectTimeout=6",
        "--",
        config.host,
        "docker " + command,
      ],
      stdin,
    );
  const checked = Effect.fn("instabox.docker")(function* (command: string) {
    const response = yield* docker(command);
    if (response.exitCode !== 0 || response.truncated)
      return yield* fail(
        "SSH or Docker failed. Check the host key, Docker access and preloaded image.",
      );
    return response.stdout.trim();
  });
  return {
    create: Effect.fn("instabox.ssh.create")(function* (box: Lease, ttlSeconds: number) {
      const id = yield* checked(
        [
          "run -d --rm --pull=never --name",
          remoteName(box),
          "--network=none --cap-drop=ALL --security-opt=no-new-privileges --user=65534:65534",
          "--pids-limit=128 --memory=512m --memory-swap=512m --cpus=1 --read-only --log-driver=none",
          "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,mode=1777 --workdir=/tmp",
          ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY"].map(
            (k) => "--env " + k + "= --env " + k.toLowerCase() + "=",
          ),
          "--entrypoint=/bin/sleep",
          config.image,
          String(ttlSeconds),
        ].join(" "),
      );
      if (!validId(id)) return yield* fail("Missing container ID. Check box status.");
      return id;
    }),
    inspect: Effect.fn("instabox.ssh.inspect")(function* (box: Lease) {
      const line = yield* checked(
        "ps -a --no-trunc --filter 'name=^/" +
          remoteName(box) +
          "$' --format '{{.ID}} {{.Names}} {{.State}}'",
      );
      if (!line) return null;
      const [id, name, state, ...extra] = line.split(" ");
      if (!validId(id) || !name || !state || extra.length)
        return yield* fail("Unexpected Docker status.");
      return { id, name, state };
    }),
    destroy: (id: string) => checked("rm -f " + id).pipe(Effect.as("absent")),
    exec: Effect.fn("instabox.ssh.exec")(function* (id: string, command: string) {
      const res = yield* docker(
        "exec -i " +
          id +
          " /usr/bin/env -i HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin timeout -s KILL 20 sh -s",
        command + "\n",
      );
      if (res.exitCode === 255)
        return yield* fail(
          "SSH connection failed or command exited 255. Check status before retrying.",
        );
      return { ...res, timedOut: res.exitCode === 137 || res.exitCode === 124 };
    }),
  };
}
