import { type KeychainGate, systemKeychainGate } from "@t3tools/shared/credentialKeychain";
import * as Runtime from "effect/Runtime";

/**
 * Ends the process even while a native keychain call is still waiting on a prompt. Such a call
 * holds a libuv thread, and both `process.exit()` and a natural exit wait for it, so a failed or
 * stopped server would otherwise stay alive without serving. Nothing else can end it but a signal.
 */
export const keychainTeardown =
  (gate: KeychainGate = systemKeychainGate): Runtime.Teardown =>
  (exit, onExit) =>
    Runtime.defaultTeardown(exit, (code) => {
      if (!gate.isBusy()) return onExit(code);
      void gate.settle(1_000).then((settled) => {
        if (settled) return onExit(code);
        // Let what was already logged leave the process first.
        process.stdout.write("", () =>
          process.stderr.write("", () => process.kill(process.pid, "SIGKILL")),
        );
      });
    });
