import { PluginError } from "@t3tools/plugin-api";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

/** Tried in order; the first one that starts runs the submit. */
const TOKSCALE_COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["tokscale"],
  ["bunx", "tokscale@latest"],
  ["npx", "-y", "tokscale@latest"],
];

const SUBMIT_ARGS = ["submit", "--no-spinner"];

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => (text + chunk).slice(-20_000),
    ),
  );

// oxlint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/** The last line tokscale printed, which is where it says what went wrong. */
const lastLine = (output: string) =>
  output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.length > 0) ?? "no output";

/**
 * Runs `tokscale submit`. Tokscale reads the session logs the agents write (p0code's included),
 * so it pushes the same totals as running it by hand, under the account `tokscale login` saved.
 */
export const submitUsage = Effect.fn("submitUsage")(function* (
  commands: ReadonlyArray<ReadonlyArray<string>> = TOKSCALE_COMMANDS,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const [command = "", ...prefix] of commands) {
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const resolved = yield* resolveSpawnCommand(command, [...prefix, ...SUBMIT_ARGS]);
        const child = yield* spawner
          .spawn(ChildProcess.make(resolved.command, resolved.args, { shell: resolved.shell }))
          .pipe(Effect.option);
        // Not installed: try the next command.
        if (child._tag === "None") return undefined;
        const [stdout, stderr, code] = yield* Effect.all(
          [collect(child.value.stdout), collect(child.value.stderr), child.value.exitCode],
          { concurrency: "unbounded" },
        );
        return { code, output: `${stdout}\n${stderr}` };
      }),
    ).pipe(
      Effect.timeout("10 minutes"),
      Effect.mapError(
        () => new PluginError({ message: "Tokscale didn't finish the submit in 10 minutes." }),
      ),
    );
    if (outcome === undefined) continue;
    if (outcome.code !== 0) {
      return yield* new PluginError({
        message: `Tokscale submit failed: ${lastLine(outcome.output)}`,
      });
    }
    return;
  }
  return yield* new PluginError({
    message: "Tokscale isn't installed. Install it with `bun add -g tokscale`, then `tokscale login`.",
  });
});
