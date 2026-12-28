import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { runSandboxCode } from "./codeRunner.ts";

const snippet = { language: "javascript", code: "console.log('hello')" } as const;

function fixture(
  env: NodeJS.ProcessEnv,
  options: { missingDocker?: boolean; stall?: boolean; output?: string; code?: number } = {},
) {
  const commands: ChildProcess.StandardCommand[] = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
    const inspect = command.args.includes("inspect");
    const code = ChildProcessSpawner.ExitCode(
      inspect
        ? Number(options.missingDocker === true && command.command === "docker")
        : (options.code ?? 0),
    );
    const stalled = options.stall && command.args.includes("run");
    return Effect.sync(() => {
      commands.push(command);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: stalled ? Effect.never : Effect.succeed(code),
        exitStatus: stalled ? Effect.never : Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(Boolean(stalled)),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(Buffer.from(options.output ?? "hello")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    });
  });
  const run = (input: Parameters<typeof runSandboxCode>[0]) =>
    runSandboxCode(input).pipe(
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  return { run, commands };
}

it.effect("ignores remote defaults and only sends code to a preloaded local engine", () =>
  Effect.gen(function* () {
    const { run, commands } = fixture(
      {
        DOCKER_HOST: "tcp://remote.example",
        DOCKER_CONTEXT: "remote",
        CONTAINER_HOST: "ssh://other.example",
        ADMIN_TOKEN: "private",
      },
      { missingDocker: true },
    );
    expect((yield* run(snippet)).provider).toBe("local");
    expect(commands.map((command) => command.command)).toEqual([
      "docker",
      "docker",
      "podman",
      "podman",
    ]);
    expect(commands[0]!.args.slice(0, 2)).toEqual(["--context", "default"]);
    const command = commands[3]!;
    expect(command.args).toEqual(
      expect.arrayContaining([
        "--remote=false",
        "--network=none",
        "--pull=never",
        "--read-only",
        "--rm",
        "--user=65534:65534",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=256m",
        "--pids-limit=64",
        "--cpus=1",
        "--http-proxy=false",
        "node",
      ]),
    );
    expect(command.args).not.toContain(snippet.code);
    expect(command.options.stdin).toSatisfy(Stream.isStream);
    for (const cmd of commands) {
      expect(cmd.options.extendEnv).not.toBe(true);
      expect(JSON.stringify(cmd.options.env)).not.toMatch(/private|remote|other/);
    }
  }),
);

it.effect("enforces organization isolation even when a valid Boat VM is configured", () =>
  Effect.gen(function* () {
    const { commands, run } = fixture({
      P0CODE_SANDBOX_ORG_ONLY: "1",
      P0CODE_SANDBOX_ORG_CONTEXT: "workers",
      P0CODE_SANDBOX_BOAT_ID: "bx_23456789",
      P0CODE_SANDBOX_PROVIDER: "boat",
    });
    for (const provider of ["boat", "local"] as const) {
      expect(
        (yield* Effect.flip(run({ ...snippet, provider, allowPaid: true }))).message,
      ).toContain("requires the organization");
    }
    expect(commands).toHaveLength(0);
    expect((yield* run({ code: "print(1)", language: "python" })).provider).toBe("organization");
    expect(commands[1]!.args.slice(0, 3)).toEqual(["--context", "workers", "run"]);
    expect(commands[1]!.args).toContain("python3");

    const unset = fixture({ P0CODE_SANDBOX_ORG_ONLY: "1", P0CODE_SANDBOX_ORG_CONTEXT: "default" });
    yield* Effect.flip(unset.run(snippet));
    expect(unset.commands).toHaveLength(0);
  }),
);

it.effect("requires approval and an explicit Boat ID and quotes code for the remote shell", () =>
  Effect.gen(function* () {
    const { run, commands } = fixture({
      P0CODE_SANDBOX_PROVIDER: "boat",
      P0CODE_SANDBOX_BOAT_ID: "bx_23456789",
    });
    yield* Effect.flip(run(snippet));
    expect(commands).toHaveLength(0);
    const code = "echo 'hi'\n# $(echo more)";
    const result = yield* run({ language: "shell", code, allowPaid: true });
    expect(result.provider).toBe("boat");
    expect(commands).toHaveLength(1);
    const args = commands[0]!.args.map((arg) =>
      typeof arg === "string" ? arg : Redacted.value(arg),
    );
    expect(args.slice(0, 4)).toEqual(["exec", "bx_23456789", "--timeout", "20"]);
    expect(args.at(-1)).toContain(Buffer.from(code).toString("base64"));
    expect(args.at(-1)).not.toContain("echo");
    const invalid = fixture({ P0CODE_SANDBOX_BOAT_ID: "current" });
    yield* Effect.flip(invalid.run({ ...snippet, provider: "boat", allowPaid: true }));
    expect(invalid.commands).toHaveLength(0);
  }),
);

it.effect("bounds escaped output and preserves the failed program's exit status", () =>
  Effect.gen(function* () {
    const { run } = fixture({}, { output: "\0".repeat(16_000), code: 8 });
    const result = yield* run(snippet);
    expect(result.exitCode).toBe(8);
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result.stdout).length).toBeLessThanOrEqual(10_000);
  }),
);

it.effect("removes only the container it started when a run times out", () =>
  Effect.gen(function* () {
    const { commands, run } = fixture({}, { stall: true });
    const fiber = yield* Effect.forkChild(Effect.flip(run(snippet)));
    yield* TestClock.adjust("26 seconds");
    expect((yield* Fiber.join(fiber)).message).toContain("timed out");
    const args = commands[1]!.args;
    const name = args[args.indexOf("--name") + 1];
    expect(name).toMatch(/^p0-run-/);
    expect(commands[2]!.args).toEqual(["--context", "default", "rm", "-f", name]);
  }),
);
