// @effect-diagnostics nodeBuiltinImport:off - proves process exit behavior in a real child.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

/**
 * Fails an Effect program on a keychain read that is stuck in native code. Opening a FIFO nobody
 * writes to holds a libuv thread the same way a prompted keychain call does.
 */
const script = (fifo: string) => `
import * as NodeFSP from "node:fs/promises";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { boundedKeychainStore, createKeychainGate, memoryKeychainStore } from "@t3tools/shared/credentialKeychain";
import * as Effect from "effect/Effect";
import { keychainTeardown } from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "keychainExit.ts")).href)};

const gate = createKeychainGate(100);
const store = boundedKeychainStore(
  { ...memoryKeychainStore(), get: async () => void (await NodeFSP.open(${JSON.stringify(fifo)}, "r")) },
  gate,
);
Effect.tryPromise(() => store.get("ns:token")).pipe(
  Effect.tapError(() => Effect.sync(() => process.stdout.write("gave up\\n"))),
  NodeRuntime.runMain({ teardown: keychainTeardown(gate), disableErrorReporting: true }),
);
`;

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("keychainTeardown", () => {
  it("ends a process whose keychain call is still stuck in native code", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p0code-keychain-exit-"));
    roots.push(root);
    const fifo = NodePath.join(root, "prompt");
    NodeChildProcess.execFileSync("mkfifo", [fifo]);

    // Run from this package so the child resolves the same modules the server does.
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "--eval", script(fifo)],
      { cwd: NodePath.join(import.meta.dirname, ".."), timeout: 12_000 },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    const signal = await new Promise((resolve) => child.on("exit", (_code, name) => resolve(name)));

    // The spawn timeout would end it with SIGTERM; the teardown has to get there first.
    assert.include(output, "gave up");
    assert.equal(signal, "SIGKILL", output);
  });
});
