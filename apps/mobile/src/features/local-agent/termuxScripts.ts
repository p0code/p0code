// Shell scripts the app asks Termux to run. They take no user input, so nothing needs quoting.
// The server is the official linux-arm64 `p0` release inside a proot-distro Debian: the release is
// a glibc executable, and Termux itself is bionic.

import { AuthRelayConfigureScope, AuthStandardClientScopes } from "@t3tools/contracts";

export const LOCAL_PORT = 3773;
export const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_PORT}`;

const P0 = "/root/.local/bin/p0";
const PID_FILE = "/root/.p0-local.pid";
const SERVER_ARGS = `serve --host 127.0.0.1 --port ${LOCAL_PORT}`;
// Only signal the process we started. A PID can outlive its server and be reused.
const IS_RUNNING = `pid=$(cat ${PID_FILE} 2>/dev/null) && echo "$pid" | grep -Eq "^[1-9][0-9]*$" && tr "\\000" " " < "/proc/$pid/cmdline" | grep -Fq " ${SERVER_ARGS} "`;
const INSTALL_SCRIPT = "https://raw.githubusercontent.com/p0code/p0code/main/scripts/install.sh";

const inDebian = (script: string) => `proot-distro login p0code -- /bin/sh -c '${script}'`;

/** Pasted into Termux by the user, once. The last step lets p0code send Termux commands. */
export const SETUP_SCRIPT = [
  "pkg install -y proot-distro",
  "{ proot-distro login p0code -- /bin/true 2>/dev/null || proot-distro install --name p0code debian:trixie; }",
  inDebian(
    `apt-get update && apt-get install -y curl ca-certificates git libatomic1 && curl -fsSL ${INSTALL_SCRIPT} -o /root/p0-install.sh && sh /root/p0-install.sh`,
  ),
  "mkdir -p ~/.termux",
  "{ grep -qx allow-external-apps=true ~/.termux/termux.properties 2>/dev/null || echo allow-external-apps=true >> ~/.termux/termux.properties; }",
  "termux-reload-settings",
].join(" && ");

/** Prints `installed` when setup has put `p0` in the Debian root. */
export const CHECK_INSTALLED_SCRIPT = inDebian(`test -x ${P0} && echo installed`);

/** Exits 0 while the server started by START_SCRIPT runs. */
export const STATUS_SCRIPT = inDebian(IS_RUNNING);

/** Runs for the server's lifetime as a Termux task. Logs go to a file, not Termux's memory. */
export const START_SCRIPT = `exec ${inDebian(
  `${IS_RUNNING} && exit 0; umask 077; echo $$ > ${PID_FILE} && exec ${P0} ${SERVER_ARGS}`,
)} > "$TMPDIR/p0-local.log" 2>&1`;

const READ_ID = "cat /root/.p0code/userdata/environment-id";
export const SAVED_ID_SCRIPT = inDebian(READ_ID);
export const IDENTITY_SCRIPT = inDebian(`${IS_RUNNING} && ${READ_ID}`);
export const STOP_SCRIPT = inDebian(`${IS_RUNNING} && kill "$pid"`);

/** Mints a five-minute one-time pairing code for this phone. */
const PAIR = `${IS_RUNNING} && exec ${P0} auth pairing create --json --ttl 5m --label "This phone"`;
export const PAIR_SCRIPT = inDebian(PAIR);
// --scope replaces the default grant. Only the phone hosting the server can opt into relay setup.
export const PAIR_RELAY_HOST_SCRIPT = inDebian(
  [
    PAIR,
    ...[...AuthStandardClientScopes, AuthRelayConfigureScope].map((scope) => `--scope ${scope}`),
  ].join(" "),
);

export function parsePairingCredential(stdout: string): string | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start, end + 1));
    if (typeof parsed !== "object" || parsed === null || !("credential" in parsed)) return null;
    return typeof parsed.credential === "string" && parsed.credential.length > 0
      ? parsed.credential
      : null;
  } catch {
    return null;
  }
}
