import * as NodeNet from "node:net";
import type { DesktopDiscoveredSshHost } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const network = Schema.Struct({
  nwid: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/i)),
  status: Schema.String.check(Schema.isPattern(/^[A-Z_]+$/)),
  type: Schema.String.check(Schema.isPattern(/^[A-Z_]+$/)),
  assignedAddresses: Schema.Array(Schema.String),
});
export type ZeroTierNetwork = typeof network.Type;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(network)));

export class ZeroTierUnavailable extends Schema.TaggedError<ZeroTierUnavailable>()(
  "ZeroTierUnavailable",
  {},
) {
  override get message() {
    return "Cannot read ZeroTier networks. Check that zerotier-cli -j listnetworks works as this user.";
  }
}

function parseAddress(cidr: string) {
  const [address, bits, extra] = cidr.split("/");
  if (
    !address ||
    !bits ||
    extra !== undefined ||
    !/^[1-9]\d{0,2}$/.test(bits) ||
    address.includes("%")
  )
    return null;
  const family = NodeNet.isIP(address);
  const prefix = Number(bits);
  if (!family || prefix > (family === 4 ? 32 : 128)) return null;
  return { address, prefix, family };
}

// Return only the fields we need. Never expose the daemon's full response through IPC.
export const listZeroTierNetworks = Effect.fn("ssh.listZeroTierNetworks")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const raw = yield* spawner
    .string(ChildProcess.make("zerotier-cli", ["-j", "listnetworks"], { stderr: "ignore" }))
    .pipe(
      Effect.timeout("2 seconds"),
      Effect.mapError(() => new ZeroTierUnavailable()),
    );
  const networks = decode(raw);
  if (Option.isNone(networks)) return yield* new ZeroTierUnavailable();
  return networks.value.map((item) => ({
    ...item,
    assignedAddresses: item.assignedAddresses.filter((address) => parseAddress(address) !== null),
  }));
});

export function zeroTierSource(network: ZeroTierNetwork, host: string) {
  if (
    network.type !== "PRIVATE" ||
    network.status !== "OK" ||
    !NodeNet.isIP(host) ||
    host.includes("%")
  )
    return undefined;
  for (const cidr of network.assignedAddresses) {
    const local = parseAddress(cidr);
    if (!local || local.family !== NodeNet.isIP(host)) continue;
    const type = local.family === 4 ? "ipv4" : "ipv6";
    const subnet = new NodeNet.BlockList();
    subnet.addSubnet(local.address, local.prefix, type);
    if (subnet.check(host, type)) return local.address;
  }
  return undefined;
}

export const markZeroTierHosts = Effect.fn("ssh.markZeroTierHosts")(function* (
  hosts: readonly DesktopDiscoveredSshHost[],
) {
  if (!hosts.some((host) => NodeNet.isIP(host.hostname))) return hosts;
  const networks = yield* listZeroTierNetworks().pipe(Effect.orElseSucceed(() => []));
  return hosts.map((host) =>
    networks.some((item) => zeroTierSource(item, host.hostname))
      ? { ...host, zeroTier: true }
      : host,
  );
});
