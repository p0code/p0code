// @effect-diagnostics nodeBuiltinImport:off -- Read the host operator's private configuration.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { definePlugin, PluginContext, PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isPluginError = Schema.is(PluginError);
const id = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 999999999 }));
const label = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/));
const configSchema = Schema.Struct({
  origin: Schema.String,
  token: Schema.String.check(Schema.isPattern(/^[\w.-]+@[\w.-]+![\w.-]+=[\w-]+$/)),
  node: label,
  storage: label,
  bridge: label,
  pool: label,
  ids: Schema.Array(id).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  debian: Schema.String.check(
    Schema.isPattern(/^[\w.-]+:vztmpl\/debian-[\w.-]+\.tar\.(?:zst|gz|xz)$/),
  ),
  alpine: Schema.String.check(
    Schema.isPattern(/^[\w.-]+:vztmpl\/alpine-[\w.-]+\.tar\.(?:zst|gz|xz)$/),
  ),
  publicKey: Schema.String.check(Schema.isPattern(/^ssh-ed25519 [A-Za-z0-9+/]+=*(?: [^\r\n]+)?$/)),
  cores: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
  memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 65536 })),
  diskGiB: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 512 })),
});
type Config = typeof configSchema.Type;
const os = Schema.Literals(["debian", "alpine"]);
const guest = Schema.Struct({
  vmid: id,
  os,
  hostname: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)),
});
const task = Schema.String.check(Schema.isPattern(/^UPID:[\w.@!:-]{1,512}$/));
export const lxcActions = {
  options: {
    input: Schema.Struct({}),
    output: Schema.Struct({
      ids: Schema.Array(id),
      cores: Schema.Int,
      memoryMiB: Schema.Int,
      diskGiB: Schema.Int,
    }),
  },
  create: { input: guest, output: Schema.Struct({ vmid: id, task }) },
  progress: {
    input: Schema.Struct({ task }),
    output: Schema.Struct({ status: Schema.String, exit: Schema.NullOr(Schema.String) }),
  },
  status: {
    input: Schema.Struct({ vmid: id }),
    output: Schema.Struct({ status: Schema.String, addresses: Schema.Array(Schema.String) }),
  },
};

const error = (message: string) => new PluginError({ message });
export function parseConfig(text: string): Config {
  try {
    const c = Schema.decodeUnknownSync(configSchema)(JSON.parse(text));
    const url = new URL(c.origin);
    if (
      url.protocol === "https:" &&
      url.origin === c.origin &&
      new Set(c.ids).size === c.ids.length
    )
      return c;
  } catch {
    /* Schema diagnostics can contain the API token. */
  }
  throw error("Invalid Proxmox config.json. Check the HTTPS origin, token, templates and limits.");
}

export function makeLxcActions(c: Config, send: typeof fetch) {
  const check = (vmid: number) =>
    c.ids.includes(vmid)
      ? Effect.void
      : Effect.fail(error("Container ID is outside the configured slots."));
  const request = <A>(path: string, schema: Schema.Codec<A, unknown>, body?: URLSearchParams) =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await send(c.origin + "/api2/json/nodes/" + c.node + path, {
          method: body ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
          headers: { Authorization: "PVEAPIToken=" + c.token },
          ...(body ? { body } : {}),
        });
        if (!res.ok)
          throw error(
            "Proxmox returned HTTP " +
              res.status +
              ". Check the ID, template and token permissions.",
          );
        return (await res.json()) as unknown;
      },
      catch: (cause) =>
        isPluginError(cause)
          ? cause
          : error(
              "Proxmox request failed. Check connectivity, TLS and the task status before retrying.",
            ),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Unknown }))),
      Effect.flatMap(({ data }) => Schema.decodeUnknownEffect(schema)(data)),
      Effect.mapError((e) => (isPluginError(e) ? e : error("Invalid Proxmox response."))),
    );
  return {
    options: () =>
      Effect.succeed({ ids: c.ids, cores: c.cores, memoryMiB: c.memoryMiB, diskGiB: c.diskGiB }),
    create: Effect.fn("proxmox.create")(function* (input: typeof guest.Type) {
      yield* check(input.vmid);
      const body = new URLSearchParams({
        vmid: String(input.vmid),
        hostname: input.hostname,
        ostemplate: c[input.os],
        pool: c.pool,
        rootfs: c.storage + ":" + c.diskGiB,
        cores: String(c.cores),
        memory: String(c.memoryMiB),
        swap: "0",
        net0: "name=eth0,bridge=" + c.bridge + ",ip=dhcp,firewall=1",
        unprivileged: "1",
        start: "1",
        onboot: "1",
        "ssh-public-keys": c.publicKey,
      });
      return { vmid: input.vmid, task: yield* request("/lxc", task, body) };
    }),
    progress: Effect.fn("proxmox.progress")(function* (input: { readonly task: string }) {
      const parts = input.task.split(":");
      if (parts[1] !== c.node || parts[5] !== "vzcreate" || !c.ids.includes(Number(parts[6])))
        return yield* error("Expected a creation task for a configured slot.");
      const result = yield* request(
        "/tasks/" + encodeURIComponent(input.task) + "/status",
        Schema.Struct({ status: Schema.String, exitstatus: Schema.optionalKey(Schema.String) }),
      );
      return { status: result.status, exit: result.exitstatus ?? null };
    }),
    status: Effect.fn("proxmox.status")(function* ({ vmid }: { readonly vmid: number }) {
      yield* check(vmid);
      const base = "/lxc/" + vmid;
      const { status } = yield* request(
        base + "/status/current",
        Schema.Struct({ status: Schema.String }),
      );
      if (status !== "running") return { status, addresses: [] };
      const interfaces = yield* request(
        base + "/interfaces",
        Schema.Array(
          Schema.Struct({ name: Schema.String, inet: Schema.optionalKey(Schema.String) }),
        ),
      );
      return {
        status,
        addresses: interfaces.flatMap((i) =>
          i.name === "eth0" && i.inet ? [i.inet.split("/")[0] ?? i.inet] : [],
        ),
      };
    }),
  };
}
export const proxmoxPlugin = definePlugin({
  manifest: {
    id: "proxmox-lxc",
    name: "Proxmox LXC",
    version: "1.0.0",
    description:
      "Create unprivileged Debian and Alpine deployment containers in operator-configured Proxmox slots.",
    unofficial: true,
    capabilities: ["network:outbound", "agent:instructions"],
    externalServices: ["Configured Proxmox VE server"],
    httpRoutes: [],
  },
  actions: lxcActions,
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    const config = yield* Effect.tryPromise({
      try: async () =>
        parseConfig(await NodeFSP.readFile(NodePath.join(context.dataDir, "config.json"), "utf8")),
      catch: (e) =>
        isPluginError(e)
          ? e
          : error(
              "Add plugins/proxmox-lxc/config.json in the server state directory before enabling.",
            ),
    });
    return {
      actions: makeLxcActions(config, fetch),
      agentInstructions: Effect.succeed(
        "For requested Debian or Alpine LXCs use p0_code with p0.proxmox.options(), create({vmid,hostname,os}), progress({task}) and status({vmid}). Check task success before deploying.",
      ),
    };
  }),
});
