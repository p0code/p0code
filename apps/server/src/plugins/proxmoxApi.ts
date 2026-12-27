// @effect-diagnostics nodeBuiltinImport:off -- Verify the operator's static test network addresses.
import * as NodeNet from "node:net";
import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const isPluginError = Schema.is(PluginError);
export const id = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 999999999 }));
const label = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/));
const publicKey = Schema.String.check(
  Schema.isPattern(/^ssh-ed25519 [A-Za-z0-9+/]+=*(?: [^\r\n]+)?$/),
);
const slots = Schema.Array(Schema.Struct({ vmid: id, ipv4: Schema.String })).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(16),
);
const testBoxes = Schema.Struct({
  bridge: label,
  pool: label,
  publicKey,
  ttlMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
  slots,
  vms: Schema.optionalKey(
    Schema.Struct({
      image: Schema.String.check(
        Schema.isPattern(/^[a-zA-Z0-9][\w.-]{0,62}:import\/debian-[\w.-]+\.raw$/),
      ),
      slots,
    }),
  ),
});
const configSchema = Schema.Struct({
  origin: Schema.String,
  token: Schema.String.check(Schema.isPattern(/^[\w.-]+@[\w.-]+![\w.-]+=[\w-]+$/)),
  node: label,
  storage: label,
  bridge: label,
  pool: label,
  ids: Schema.Array(id).check(Schema.isMaxLength(100)),
  debian: Schema.String.check(
    Schema.isPattern(/^[\w.-]+:vztmpl\/debian-[\w.-]+\.tar\.(?:zst|gz|xz)$/),
  ),
  alpine: Schema.String.check(
    Schema.isPattern(/^[\w.-]+:vztmpl\/alpine-[\w.-]+\.tar\.(?:zst|gz|xz)$/),
  ),
  publicKey,
  testBoxes: Schema.optionalKey(testBoxes),
  cores: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
  memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 65536 })),
  diskGiB: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 512 })),
});
export type Config = typeof configSchema.Type;
const isConfig = Schema.is(configSchema);
const settingChecks = Object.entries(configSchema.fields).map(([name, field]) => ({
  name,
  valid: Schema.is(Schema.Struct({ [name]: field })),
}));
export const os = Schema.Literals(["debian", "alpine"]);
export const task = Schema.String.check(Schema.isPattern(/^UPID:[\w.@!:-]{1,512}$/));
export const error = (message: string) => new PluginError({ message });
/** Names the settings to fix. Never include values or schema diagnostics: they can hold the token. */
const invalid = (problem: string) => error("Invalid Proxmox config.json. " + problem);

export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid("It is not valid JSON.");
  }
  if (!isConfig(raw)) {
    const wrong = settingChecks.filter(({ valid }) => !valid(raw)).map(({ name }) => name);
    throw invalid("Missing or invalid settings: " + wrong.join(", ") + ".");
  }
  const boxes = raw.testBoxes;
  const reserved = [...(boxes?.slots ?? []), ...(boxes?.vms?.slots ?? [])];
  const ids = [...raw.ids, ...reserved.map((s) => s.vmid)];
  const origin = URL.canParse(raw.origin) ? new URL(raw.origin) : null;
  if (origin?.protocol !== "https:" || origin.origin !== raw.origin)
    throw invalid("origin must look like https://pve.example.com:8006, with no path or sign-in.");
  if (ids.length === 0) throw invalid("Reserve at least one ID in ids or testBoxes.slots.");
  if (new Set(ids).size !== ids.length) throw invalid("Each reserved ID must be used only once.");
  if (boxes?.bridge === raw.bridge || boxes?.pool === raw.pool)
    throw invalid("testBoxes needs its own pool and bridge.");
  if (boxes?.vms?.image.startsWith(raw.storage + ":"))
    throw invalid("Use read-only template storage for the test VM image.");
  if (
    new Set(reserved.map((s) => s.ipv4)).size !== reserved.length ||
    !reserved.every(
      ({ ipv4 }) =>
        NodeNet.isIPv4(ipv4) &&
        /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(ipv4) &&
        !/\.(?:0|255)$/.test(ipv4),
    )
  )
    throw invalid("Each testBoxes slot needs its own private IPv4 host address.");
  return raw;
}

export function makeProxmoxApi(c: Config, send: typeof fetch) {
  const request = <A>(
    path: string,
    schema: Schema.Codec<A, unknown>,
    body?: URLSearchParams | "DELETE",
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await send(
          c.origin +
            "/api2/json" +
            (path.startsWith("/cluster/") ? path : "/nodes/" + c.node + path),
          {
            method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            headers: { Authorization: "PVEAPIToken=" + c.token },
            ...(body && body !== "DELETE" ? { body } : {}),
          },
        );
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
  const create = (vmid: number, distro: typeof os.Type, settings: Record<string, string>) =>
    request(
      "/lxc",
      task,
      new URLSearchParams({
        vmid: String(vmid),
        ostemplate: c[distro],
        rootfs: c.storage + ":" + c.diskGiB,
        cores: String(c.cores),
        memory: String(c.memoryMiB),
        swap: "0",
        unprivileged: "1",
        start: "1",
        ...settings,
      }),
    );
  const progress = (upid: string) =>
    request(
      "/tasks/" + encodeURIComponent(upid) + "/status",
      Schema.Struct({ status: Schema.String, exitstatus: Schema.optionalKey(Schema.String) }),
    );
  return { request, create, progress };
}
