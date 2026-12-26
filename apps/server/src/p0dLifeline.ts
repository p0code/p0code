// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- This watches process.stdin before the Effect runtime starts.
import type * as NodeStream from "node:stream";

const SHUTDOWN_GRACE_MS = 10_000;

/** Shuts this server down when `input` ends, which it does however the p0d holding it goes away. */
export function shutDownWithP0d(input: NodeStream.Readable, runtime: NodeJS.Process): void {
  // Agent processes started later must not inherit it.
  delete runtime.env.P0D_LIFELINE;
  let ended = false;
  const shutDown = () => {
    if (ended) return;
    ended = true;
    setTimeout(() => runtime.exit(1), SHUTDOWN_GRACE_MS).unref();
    if (!runtime.emit("SIGTERM", "SIGTERM")) runtime.exit();
  };
  input.on("error", shutDown);
  input.on("end", shutDown);
  input.on("close", shutDown);
  input.resume();
}
