import { expect, it } from "vite-plus/test";
import {
  PAIR_SCRIPT,
  PAIR_RELAY_HOST_SCRIPT,
  START_SCRIPT,
  STATUS_SCRIPT,
  STOP_SCRIPT,
  parsePairingCredential,
} from "./termuxScripts";

it("keeps the local server on loopback and tracks it by pid", () => {
  expect(START_SCRIPT).toContain("serve --host 127.0.0.1 --port 3773");
  expect(START_SCRIPT).toContain("echo $$ > /root/.p0-local.pid && exec /root/.local/bin/p0");
  expect(STATUS_SCRIPT).toContain("/proc/$pid/cmdline");
  expect(STOP_SCRIPT).toContain('kill "$pid"');
  // Each inner script sits in one single-quoted sh -c argument.
  for (const script of [START_SCRIPT, STATUS_SCRIPT, STOP_SCRIPT]) {
    expect(script.split("'")).toHaveLength(3);
  }
  expect(PAIR_SCRIPT).toContain("/proc/$pid/cmdline");
  expect(PAIR_SCRIPT).toContain("auth pairing create --json --ttl 5m");
  expect(PAIR_SCRIPT).not.toContain("relay:configure");
  for (const scope of ["access:write", "relay:write", "relay:configure", "orchestration:operate"]) {
    expect(PAIR_RELAY_HOST_SCRIPT).toContain(`--scope ${scope}`);
  }
  expect(PAIR_RELAY_HOST_SCRIPT).not.toContain("plugins:manage");
});

it("reads the credential from `p0 auth pairing create --json`", () => {
  const stdout = `warning: proot\n${JSON.stringify(
    { id: "p1", credential: "one-time", scopes: [], expiresAt: "2026-12-18T00:00:00Z" },
    null,
    2,
  )}\n`;
  expect(parsePairingCredential(stdout)).toBe("one-time");
  expect(parsePairingCredential("")).toBeNull();
  expect(parsePairingCredential('{"credential":""}')).toBeNull();
  expect(parsePairingCredential("{not json}")).toBeNull();
});
