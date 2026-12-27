// @effect-diagnostics nodeBuiltinImport:off -- Read the host operator's private configuration.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { definePlugin, PluginContext } from "@t3tools/plugin-api";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type Config,
  error,
  id,
  isPluginError,
  makeProxmoxApi,
  os,
  parseConfig,
  task,
} from "./proxmoxApi.ts";
import { boxActions, makeTestBoxes, sshReady } from "./proxmoxBoxes.ts";

export { parseConfig };
const guest = Schema.Struct({
  vmid: id,
  os,
  hostname: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)),
});
export const lxcActions = {
  ...boxActions,
  options: {
    input: Schema.Struct({}),
    output: Schema.Struct({
      ids: Schema.Array(id),
      cores: Schema.Int,
      memoryMiB: Schema.Int,
      diskGiB: Schema.Int,
      testBoxes: Schema.optionalKey(
        Schema.Struct({
          capacity: Schema.Int,
          ttlMinutes: Schema.Int,
          vmCapacity: Schema.optionalKey(Schema.Int),
        }),
      ),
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

export function makeLxcActions(c: Config, send: typeof fetch) {
  const check = (vmid: number) =>
    c.ids.includes(vmid)
      ? Effect.void
      : Effect.fail(error("Container ID is outside the configured slots."));
  const { request, create, progress } = makeProxmoxApi(c, send);
  return {
    options: () =>
      Effect.succeed({
        ids: c.ids,
        cores: c.cores,
        memoryMiB: c.memoryMiB,
        diskGiB: c.diskGiB,
        ...(c.testBoxes
          ? {
              testBoxes: {
                capacity: c.testBoxes.slots.length,
                ttlMinutes: c.testBoxes.ttlMinutes,
                ...(c.testBoxes.vms ? { vmCapacity: c.testBoxes.vms.slots.length } : {}),
              },
            }
          : {}),
      }),
    create: Effect.fn("proxmox.create")(function* (input: typeof guest.Type) {
      yield* check(input.vmid);
      const created = yield* create(input.vmid, input.os, {
        hostname: input.hostname,
        pool: c.pool,
        net0: "name=eth0,bridge=" + c.bridge + ",ip=dhcp,firewall=1",
        onboot: "1",
        "ssh-public-keys": c.publicKey,
      });
      return { vmid: input.vmid, task: created };
    }),
    progress: Effect.fn("proxmox.progress")(function* (input: { readonly task: string }) {
      const parts = input.task.split(":");
      if (parts[1] !== c.node || parts[5] !== "vzcreate" || !c.ids.includes(Number(parts[6])))
        return yield* error("Expected a creation task for a configured slot.");
      const result = yield* progress(input.task);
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
const setupGuide = "https://github.com/p0code/p0code/blob/main/docs/proxmox/README.md";

export const readConfig = (file: string) =>
  Effect.tryPromise({
    try: async () => parseConfig(await NodeFSP.readFile(file, "utf8")),
    catch: (cause) => {
      if (isPluginError(cause)) return cause;
      const missing = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
      return error(
        missing
          ? "Proxmox is not set up yet. Create " + file + "."
          : "Could not read " + file + ". Check its owner and permissions.",
      );
    },
  }).pipe(
    Effect.mapError((e) =>
      error(e.message + " Afterwards, turn this plugin off and on. Setup guide: " + setupGuide),
    ),
  );

export const proxmoxPlugin = definePlugin({
  manifest: {
    id: "proxmox-lxc",
    name: "Proxmox LXC",
    version: "1.1.0",
    description:
      "Create unprivileged Debian and Alpine containers and optionally lease disposable test containers or Debian VMs.",
    unofficial: true,
    capabilities: ["network:outbound", "agent:instructions"],
    externalServices: ["Configured Proxmox VE server"],
    httpRoutes: [],
  },
  actions: lxcActions,
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    const loaded = yield* Effect.result(readConfig(NodePath.join(context.dataDir, "config.json")));
    if (loaded._tag === "Failure") {
      // Stay on but inert. Clients replace a failed start's message with a generic install error,
      // while a running plugin's status is shown as written.
      yield* context.reportStatus(loaded.failure.message);
      const refuse = () => Effect.fail(loaded.failure);
      return {
        actions: {
          options: refuse,
          create: refuse,
          progress: refuse,
          status: refuse,
          createBox: refuse,
          boxStatus: refuse,
          destroyBox: refuse,
        },
      };
    }
    const config = loaded.success;
    const random = yield* SecureRandom.SecureRandom;
    const boxes = makeTestBoxes(
      config,
      context.storage,
      fetch,
      random.uuidV4().pipe(Effect.mapError(() => error("Could not reserve a test box."))),
      sshReady,
    );
    if (config.testBoxes) {
      let needsAttention = false;
      yield* boxes.sweep.pipe(
        Effect.isFailure,
        Effect.flatMap((failed) => {
          if (failed === needsAttention) return Effect.void;
          needsAttention = failed;
          return context.reportStatus(
            failed ? "Test box cleanup failed. Check reserved IDs and tasks in Proxmox." : null,
          );
        }),
        Effect.andThen(Effect.sleep("15 seconds")),
        Effect.forever,
        Effect.forkScoped,
      );
    }
    return {
      actions: { ...makeLxcActions(config, fetch), ...boxes.actions },
      agentInstructions: Effect.succeed(
        "For persistent Debian or Alpine deployments use p0_code with p0.proxmox.options(), create({vmid,hostname,os}), progress({task}) and status({vmid}). Check task success before deploying." +
          (config.testBoxes
            ? " For disposable test boxes use p0.proxmox.createBox({os}), poll boxStatus() until SSH is ready, verify the host key, then destroyBox({leaseId}) after work and check for absent."
            : "") +
          (config.testBoxes?.vms
            ? ' For an isolated Debian VM use createBox({os:"debian",kind:"vm"}) with the same lease and cleanup steps.'
            : ""),
      ),
    };
  }),
});
