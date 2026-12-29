import * as NodeNet from "node:net";
import { resolveSshCommand } from "@t3tools/ssh/command";
import { listZeroTierNetworks, zeroTierSource, type ZeroTierNetwork } from "@t3tools/ssh/zeroTier";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class ForwardError extends Schema.TaggedError<ForwardError>()("ForwardError", {
  message: Schema.String,
}) {}

const isForwardError = Schema.is(ForwardError);
const encodeNetworks = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const zeroTierCommand = Command.make("zerotier", {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Print network IDs, status, type and assigned addresses as JSON."),
  ),
}).pipe(
  Command.withDescription("List this machine's ZeroTier networks and addresses for SSH."),
  Command.withHandler(
    Effect.fn("cli.zeroTier")(function* ({ json }) {
      const networks = yield* listZeroTierNetworks();
      if (json) return yield* Console.log(encodeNetworks(networks));
      if (!networks.length)
        return yield* Console.log("This machine has not joined a ZeroTier network.");
      for (const network of networks) {
        yield* Console.log(
          [
            network.nwid,
            network.type,
            network.status,
            network.assignedAddresses.join(", ") || "No assigned address",
          ].join("  "),
        );
      }
    }),
  ),
);

interface ForwardInput {
  readonly target: string;
  readonly remotePort: number;
  readonly localPort: number;
  readonly also?: readonly string[];
  readonly sshPort: number | undefined;
  readonly networkId: string | undefined;
}

export function forwardArgs(input: ForwardInput, networks: readonly ZeroTierNetwork[]) {
  const { target, remotePort, localPort, sshPort, networkId } = input;
  const [first, second, extra] = target.split("@");
  const host = second ?? first;
  if (
    !host ||
    extra !== undefined ||
    (second !== undefined && !/^[a-z0-9_][a-z0-9_.-]*$/i.test(first ?? "")) ||
    (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(host) && !NodeNet.isIP(host)) ||
    host.includes("%")
  ) {
    return new ForwardError({
      message: "Use an SSH alias, host or user@host. Set the SSH port with --ssh-port.",
    });
  }
  if (
    [remotePort, localPort, sshPort ?? 22].some(
      (port) => !Number.isInteger(port) || port < 1 || port > 65535,
    )
  ) {
    return new ForwardError({ message: "Ports must be between 1 and 65535." });
  }
  const forwards = [{ localPort, remotePort }];
  const listeners = new Set([localPort]);
  for (const value of input.also ?? []) {
    const match = /^(?:(\d{1,5}):)?(\d{1,5})$/.exec(value);
    if (!match) {
      return new ForwardError({
        message: "Use --also REMOTE or --also LOCAL:REMOTE with numeric ports.",
      });
    }
    const remote = Number(match[2]);
    const local = match[1] === undefined ? remote : Number(match[1]);
    if (remote < 1 || remote > 65535 || local < 1 || local > 65535) {
      return new ForwardError({ message: "Ports must be between 1 and 65535." });
    }
    if (listeners.has(local)) {
      return new ForwardError({ message: `Local port ${local} was requested more than once.` });
    }
    listeners.add(local);
    forwards.push({ localPort: local, remotePort: remote });
  }
  const args = [
    "-N",
    "-T",
    "-S",
    "none",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ForkAfterAuthentication=no",
    "-o",
    "GatewayPorts=no",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (networkId !== undefined) {
    const network = networks.find((item) => item.nwid.toLowerCase() === networkId.toLowerCase());
    const source = network && zeroTierSource(network, host);
    if (!source)
      return new ForwardError({
        message:
          "Use a peer IP on the selected online private ZeroTier subnet. Check p0 zerotier on both machines.",
      });
    // A HostName rewrite, proxy or shared master could silently select another path.
    args.push("-F", "none", "-b", source);
  }
  if (sshPort !== undefined) args.push("-p", String(sshPort));
  for (const port of forwards) {
    args.push("-L", `127.0.0.1:${port.localPort}:127.0.0.1:${port.remotePort}`);
  }
  args.push("--", target);
  return { args, forwards };
}

export const forwardCommand = Command.make("forward", {
  target: Argument.String("user@host"),
  remotePort: Argument.Int("remote-port"),
  localPort: Flag.Int("local-port").pipe(
    Flag.withDescription("Local loopback port. Defaults to the remote port."),
    Flag.optional,
  ),
  also: Flag.String("also").pipe(
    Flag.withDescription(
      "Forward another port over the same SSH connection. Repeat with REMOTE or LOCAL:REMOTE.",
    ),
    Flag.atLeast(0),
  ),
  sshPort: Flag.Int("ssh-port").pipe(Flag.withDescription("SSH server port."), Flag.optional),
  network: Flag.String("zerotier").pipe(
    Flag.withDescription(
      "Bind SSH to this private ZeroTier network ID. Use a peer IP and default keys or an agent.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Forward a remote loopback TCP service over SSH. Example: p0 forward devbox 3000 --local-port 8080",
  ),
  Command.withHandler(
    Effect.fn("cli.forward")(function* (flags) {
      const { target, remotePort } = flags;
      const localPort = Option.getOrElse(flags.localPort, () => remotePort);
      const networkId = Option.getOrUndefined(flags.network);
      const networks = networkId === undefined ? [] : yield* listZeroTierNetworks();
      const plan = forwardArgs(
        {
          target,
          remotePort,
          localPort,
          also: flags.also,
          sshPort: Option.getOrUndefined(flags.sshPort),
          networkId,
        },
        networks,
      );
      if (isForwardError(plan)) return yield* plan;
      const ssh = yield* resolveSshCommand;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const port of plan.forwards) {
        yield* Console.log(
          `Opening 127.0.0.1:${port.localPort} → ${target} (127.0.0.1:${port.remotePort}).`,
        );
      }
      yield* Console.log("Press Ctrl+C to stop.");
      const code = yield* spawner
        .exitCode(
          ChildProcess.make(ssh, plan.args, {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            forceKillAfter: "3 seconds",
          }),
        )
        .pipe(
          Effect.mapError(
            () =>
              new ForwardError({ message: "Could not run OpenSSH. Check that ssh is installed." }),
          ),
        );
      if (code !== 0)
        return yield* new ForwardError({
          message: `SSH exited with code ${code}. Check the host, authentication and local port.`,
        });
    }),
  ),
);
