// @effect-diagnostics nodeBuiltinImport:off -- A private Linux process group owns the display and its stdin lease.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

// Xvfb chooses an unused display and writes its number only after it is listening.
// Keep stdin open for the lease. Even if the backend exits unexpectedly, EOF tears
// down this process group. No client input is interpolated into either script.
const session = `
set -eu
trap 'trap "" TERM; kill -TERM -$$' EXIT
trap 'exit 0' TERM
for tool in Xvfb icewm xterm xdotool xsetroot dbus-run-session import; do
  command -v "$tool" >/dev/null
done
# Only the watcher reads the parent pipe. If the session ends first, the
# supervisor exits and terminates the watcher and X server as well.
exec 4<&0
(read -r stop || kill -TERM "$$") <&4 >/dev/null &
exec 4<&- </dev/null
mkfifo display
Xvfb -displayfd 3 -screen 0 1440x900x24 -nolisten tcp -noreset -auth "$XAUTHORITY" 3>display >/dev/null &
read -r number <display
export DISPLAY=":$number"
dbus-run-session -- sh -ec '
  cd "$HOME"
  icewm &
  wm=$!
  xsetroot -solid "#264665"
  xterm -title "p0code" -geometry 90x26+70+60 -fa monospace -fs 12 -bg "#102033" -fg white &
  xdotool search --sync --onlyvisible --class "^XTerm$" >/dev/null
  xdotool search --sync --onlyvisible --name "^TaskBar$" >/dev/null
  kill -0 "$wm"
  printf "%s\\n" "$DISPLAY" >&3
  wait "$wm"
' 3>&1 >/dev/null &
wait "$!"
`;

export interface LinuxDesktop {
  readonly env: { readonly DISPLAY: string; readonly XAUTHORITY: string };
  readonly controlId: string;
  readonly alive: () => boolean;
  readonly frame: () => Promise<string>;
  readonly stop: () => void;
}

export async function startLinuxDesktop(signal: AbortSignal): Promise<LinuxDesktop> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-desktop-"));
  const cleanup = () => NodeFSP.rm(dir, { recursive: true, force: true });
  const authority = NodePath.join(dir, "Xauthority");
  const home = NodeOS.homedir();
  const environment = {
    HOME: home,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    XAUTHORITY: authority,
    XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: NodePath.join(dir, "config"),
    XDG_CACHE_HOME: NodePath.join(dir, "cache"),
    XDG_DATA_HOME: NodePath.join(dir, "data"),
    ICEWM_PRIVCFG: dir,
  };
  try {
    // FamilyWild, empty host and display, MIT-MAGIC-COOKIE-1. Only processes
    // with this private file can use the server selected by -displayfd.
    await NodeFSP.writeFile(
      authority,
      Buffer.concat([
        Buffer.from([255, 255, 0, 0, 0, 0, 0, 18]),
        Buffer.from("MIT-MAGIC-COOKIE-1"),
        Buffer.from([0, 16]),
        NodeCrypto.randomBytes(16),
      ]),
      { mode: 0o600 },
    );
    // IceWM's normal power menu acts on the host. Stop this display from the viewer.
    await NodeFSP.writeFile(
      NodePath.join(dir, "preferences"),
      'ShowLogoutMenu=0\nRebootCommand=""\nShutdownCommand=""\nSuspendCommand=""\n',
    );
    await NodeFSP.writeFile(NodePath.join(dir, "toolbar"), "prog Terminal xterm xterm\n");
    signal.throwIfAborted();
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", session], {
      cwd: dir,
      env: environment,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const alive = () =>
      child.exitCode === null && child.signalCode === null && !child.stdin.destroyed;
    const stop = () => child.stdin.destroy();
    child.once("close", () => {
      void cleanup().catch(() => undefined);
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const display = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("Linux desktop failed to start"));
      deadline.addEventListener("abort", fail, { once: true });
      child.once("error", fail);
      child.once("close", fail);
      let line = "";
      child.stdout.on("data", (data: Buffer) => {
        line += data.toString("utf8");
        if (!line.includes("\n")) return;
        if (!/^:\d+\n$/.test(line)) return fail();
        deadline.removeEventListener("abort", fail);
        resolve(line.trim());
      });
    }).catch((error: unknown) => {
      stop();
      throw error;
    });
    const env = { DISPLAY: display, XAUTHORITY: authority };
    let capture: Promise<string> | undefined;
    const frame = () => {
      if (!alive()) throw new Error("Desktop closed");
      capture ??= execFile("import", ["-window", "root", "-quality", "75", "jpeg:-"], {
        cwd: dir,
        env: { ...environment, ...env, MAGICK_THREAD_LIMIT: "1" },
        timeout: 3000,
        maxBuffer: 3 * 1024 * 1024,
        encoding: "buffer",
      })
        .then(({ stdout }) => {
          if (!alive() || stdout[0] !== 255 || stdout[1] !== 216)
            throw new Error("Invalid desktop frame");
          return stdout.toString("base64");
        })
        .finally(() => {
          capture = undefined;
        });
      return capture;
    };
    try {
      await frame();
      signal.throwIfAborted();
      return { env, controlId: NodeCrypto.randomBytes(32).toString("hex"), alive, frame, stop };
    } catch (error) {
      stop();
      throw error;
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
