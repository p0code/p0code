import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import { makeDriver } from "./driver.ts";

const encoder = new TextEncoder();
const first = "382580ab-1368-4e85-bfa3-b02e01400c9f";
const second = "be8e0ad8-d545-4017-a55a-b02f014d4158";
const token = "0.fake-token";

interface BwsResult {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
}
interface Invocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: { readonly env?: NodeJS.ProcessEnv; readonly extendEnv?: boolean };
}

function fakeBws(answer: (id: string) => BwsResult) {
  const invocations: Array<Invocation> = [];
  const logged: Array<unknown> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const invocation = command as unknown as Invocation;
          invocations.push(invocation);
          Deferred.doneUnsafe(spawned, Effect.void);
          const result = answer(invocation.args[2]!);
          const exitCode = result.hang
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(result.stdout ?? "")),
            stderr: Stream.make(encoder.encode(result.stderr ?? "")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    NodeFileSystem.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, {
      PATH: "/bin",
      https_proxy: "http://proxy",
      BWS_SERVER_URL: "https://elsewhere.example",
      OPENAI_API_KEY: "other-credential",
    }),
    Logger.layer([Logger.make((entry) => void logged.push(entry.message))]),
  );
  return { layer, invocations, logged, spawned };
}

const found = (id: string, value: string): BwsResult => ({
  stdout: JSON.stringify({ object: "secret", id, key: "NAME", value, note: "" }),
});
const driver = makeDriver(Effect.succeedSome({ accessToken: Redacted.make(token) }));

describe("Bitwarden driver", () => {
  it.effect("hands bws the token in its environment only", () => {
    const bws = fakeBws((id) => found(id, " sk-live\n"));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({}, [first]), [" sk-live\n"]);

      const [invocation] = bws.invocations;
      assert.deepStrictEqual(
        [invocation?.command, ...(invocation?.args ?? [])],
        ["bws", "secret", "get", first, "--output", "json", "--color", "no"],
      );
      assert.isFalse(invocation?.options.extendEnv);
      const { BWS_CONFIG_FILE, ...env } = invocation?.options.env ?? {};
      assert.isString(BWS_CONFIG_FILE);
      assert.deepStrictEqual(env, {
        PATH: "/bin",
        https_proxy: "http://proxy",
        BWS_ACCESS_TOKEN: token,
      });
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("keeps readable secrets when others fail, and logs no output", () => {
    const bws = fakeBws((id) =>
      id === first ? found(id, "sk-a") : { code: 1, stderr: "leaked-stderr" },
    );
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({}, [second, first]), [undefined, "sk-a"]);
      assert.isAbove(bws.logged.length, 0);
      assert.notInclude(JSON.stringify(bws.logged), "leaked");
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("rejects output that is not the requested secret", () => {
    const answers = [
      { stdout: "" },
      { stdout: `{"id":"${first}","value":["leaked-value"]}` },
      found(second, "leaked-value"),
    ];
    const bws = fakeBws(() => answers.shift()!);
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({}, [first, first, first]), [
        undefined,
        undefined,
        undefined,
      ]);
      assert.notInclude(JSON.stringify(bws.logged), "leaked");
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("does not run bws without an access token", () => {
    const bws = fakeBws((id) => found(id, "sk-a"));
    return Effect.gen(function* () {
      const signedOut = makeDriver(Effect.succeedNone);
      assert.deepStrictEqual(yield* signedOut.read({}, [first]), [undefined]);
      assert.strictEqual(bws.invocations.length, 0);
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("keeps what it read when a later read times out", () => {
    const bws = fakeBws((id) => (id === first ? found(id, "sk-a") : { hang: true }));
    return Effect.gen(function* () {
      const reading = yield* driver.read({}, [first, second]).pipe(Effect.forkChild);
      yield* Deferred.await(bws.spawned);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* Fiber.join(reading), ["sk-a", undefined]);
    }).pipe(Effect.provide(bws.layer));
  });
});
