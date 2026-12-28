import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  SandboxCodeError,
  type SandboxCodeInput,
  type SandboxCodeOptions,
  type SandboxCodeProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

type Input = Omit<SandboxCodeInput, "provider"> & { readonly provider?: SandboxCodeProvider };
const fail = (message: string) => new SandboxCodeError({ message });

function configuration(env: NodeJS.ProcessEnv) {
  const org = env.P0CODE_SANDBOX_ORG_CONTEXT?.trim();
  const boat = env.P0CODE_SANDBOX_BOAT_ID?.trim();
  const restriction = env.P0CODE_SANDBOX_ORG_ONLY?.trim().toLowerCase();
  const organizationOnly = Boolean(restriction && restriction !== "0" && restriction !== "false");
  const provider = organizationOnly
    ? "organization"
    : env.P0CODE_SANDBOX_PROVIDER?.trim() || "local";
  return {
    provider,
    organizationOnly,
    context:
      org && org !== "default" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(org) ? org : null,
    id: boat && /^bx_[a-zA-Z0-9_-]{1,100}$/.test(boat) ? boat : null,
  };
}

export function sandboxOptions(): SandboxCodeOptions {
  const { provider, organizationOnly, context, id } = configuration(
    HostProcess.Environment.defaultValue(),
  );
  return {
    defaultProvider: provider === "organization" || provider === "boat" ? provider : "local",
    organizationOnly,
    organizationConfigured: context !== null,
    boatConfigured: id !== null,
  };
}

// Drain both streams through exit even when the caller's JSON budget has been exhausted.
const output = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    stream,
    () => ({ bytes: Buffer.alloc(10_000), size: 0 }),
    (state, chunk) => {
      if (state.size < state.bytes.length)
        state.bytes.set(chunk.subarray(0, state.bytes.length - state.size), state.size);
      state.size += chunk.length;
      return state;
    },
  ).pipe(
    Effect.map(({ bytes, size }) => {
      let text = bytes.toString("utf8", 0, size);
      let truncated = size > bytes.length;
      while (Buffer.byteLength(JSON.stringify(text)) > bytes.length) {
        text = text.slice(0, Math.floor(text.length * 0.9));
        truncated = true;
      }
      return { text, truncated };
    }),
  );

const runtime = {
  javascript: "node",
  python: "python3",
  shell: "sh",
} as const;

const run = Effect.fn("Sandbox.run")(function* (input: Input) {
  const env = yield* HostProcess.Environment;
  const { id, context, organizationOnly, provider: defaultProvider } = configuration(env);
  const provider = input.provider ?? defaultProvider;
  if (organizationOnly && provider !== "organization") {
    return yield* fail("This server requires the organization sandbox.");
  }
  if (
    !input.code.trim() ||
    input.code.length > 8000 ||
    input.code.includes("\0") ||
    !Object.hasOwn(runtime, input.language)
  ) {
    return yield* fail("Choose a supported language and enter up to 8,000 characters of code.");
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  // Avoid inheriting DOCKER_HOST, DOCKER_CONTEXT, CONTAINER_HOST, server secrets or project variables.
  const base = {
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
      SystemRoot: env.SystemRoot,
      LOCALAPPDATA: env.LOCALAPPDATA,
      APPDATA: env.APPDATA,
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      ...(provider === "organization" ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}),
    },
    extendEnv: false,
    forceKillAfter: "1 second",
  } as const;

  const execute = Effect.fn("Sandbox.execute")(
    function* (command: ChildProcess.StandardCommand) {
      const child = yield* spawner.spawn(command);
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
    Effect.timeout("25 seconds"),
    Effect.mapError((error) =>
      fail(
        error._tag === "TimeoutError"
          ? "Sandbox command timed out."
          : "Could not run the sandbox command. Check the provider CLI and connection.",
      ),
    ),
  );

  if (provider === "boat") {
    if (!id)
      return yield* fail("Set P0CODE_SANDBOX_BOAT_ID to a dedicated Boat sandbox on this server.");
    if (input.allowPaid !== true)
      return yield* fail("Boat can incur charges. Approve paid execution first.");
    // The Boat CLI transports a remote shell command. Only base64 crosses that quoting boundary.
    const encoded = Buffer.from(input.code).toString("base64");
    const script = `printf %s '${encoded}' | base64 -d | ${runtime[input.language]} -`;
    const result = yield* execute(
      ChildProcess.make(
        "boat",
        ["exec", Redacted.make(id), "--timeout", "20", "--", "sh", "-c", Redacted.make(script)],
        { ...base, stdin: "ignore" },
      ),
    );
    return { provider, ...result } as const;
  }

  if (provider !== "local" && provider !== "organization")
    return yield* fail("Invalid sandbox provider.");
  if (provider === "organization" && !context)
    return yield* fail("Set P0CODE_SANDBOX_ORG_CONTEXT to a named Docker context on this server.");
  const images =
    input.language === "python"
      ? ["docker.io/library/python:3.13-alpine"]
      : ["docker.io/library/node:24-alpine", "docker.io/library/node:24-bookworm"];
  const engines = [
    { engine: "docker", prefix: ["--context", provider === "organization" ? context! : "default"] },
  ];
  if (provider === "local" && platform === "linux")
    engines.push({ engine: "podman", prefix: ["--remote=false"] });

  // Resolve an installed image before sending code. Never retry a program on another runtime.
  const target = yield* Effect.findFirst(
    engines.flatMap((engine) => images.map((image) => ({ ...engine, image }))),
    ({ engine, prefix, image }) =>
      spawner
        .exitCode(
          ChildProcess.make(engine, [...prefix, "image", "inspect", image], {
            ...base,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.timeout("3 seconds"),
          Effect.map((code) => Number(code) === 0),
          Effect.orElseSucceed(() => false),
        ),
  );
  if (Option.isNone(target))
    return yield* fail(`Check the ${provider} container engine and preload ${images[0]}.`);
  const { engine, prefix, image } = target.value;
  const random = yield* SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const name = `p0-run-${yield* random.uuidV4()}`;
  const command = ChildProcess.make(
    engine,
    [
      ...prefix,
      "run",
      "--name",
      name,
      "--rm",
      "--pull=never",
      "--interactive",
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user=65534:65534",
      "--pids-limit=64",
      "--memory=256m",
      "--memory-swap=256m",
      "--cpus=1",
      "--read-only",
      "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
      "--workdir=/tmp",
      "--log-driver=none",
      // Docker can inject proxy credentials from its own config even with a clean CLI environment.
      ...(engine === "docker"
        ? ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "FTP_PROXY"].flatMap((key) => [
            "--env",
            key + "=",
            "--env",
            key.toLowerCase() + "=",
          ])
        : ["--http-proxy=false", "--read-only-tmpfs=false"]),
      "--entrypoint=/usr/bin/env",
      image,
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "HOME=/tmp",
      "timeout",
      "-s",
      "KILL",
      "20",
      runtime[input.language],
      "-",
    ],
    { ...base, stdin: Stream.make(Buffer.from(input.code)) },
  );
  // --rm handles ordinary exits. Interrupting the local CLI may leave its container running.
  const cleanup = spawner
    .exitCode(
      ChildProcess.make(engine, [...prefix, "rm", "-f", name], {
        ...base,
        stdin: "ignore",
        stderr: "ignore",
        stdout: "ignore",
      }),
    )
    .pipe(Effect.timeout("3 seconds"), Effect.ignore);
  const result = yield* execute(command).pipe(Effect.onError(() => cleanup));
  if (result.exitCode === 125)
    return yield* fail(
      "The container engine could not start the sandbox. Check image and resource limits.",
    );
  return { provider, ...result } as const;
});

export const runSandboxCode = Effect.fn("runSandboxCode")(function* (input: Input) {
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  return yield* Option.isSome(spawner)
    ? run(input).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value))
    : run(input).pipe(Effect.provide(NodeServices.layer));
});
