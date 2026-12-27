// @effect-diagnostics nodeBuiltinImport:off -- Read a bounded SSH banner from an operator-reserved address.
import * as NodeNet from "node:net";
import type { DeployProviderStorage, PluginError } from "@t3tools/plugin-api";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type Config, error, id, makeProxmoxApi, os, task } from "./proxmoxApi.ts";
import { checkVmImage, createVm, ownsVm } from "./proxmoxVms.ts";

const leaseId = Schema.String.check(Schema.isUUID(4));
const owner = { threadId: Schema.NonEmptyString };
const leaseSchema = Schema.Struct({
  ...owner,
  leaseId,
  vmid: id,
  os,
  expiresAt: Schema.Int,
  origin: Schema.String,
  node: Schema.String,
  ipv4: Schema.String,
  vm: Schema.optionalKey(Schema.Struct({ pool: Schema.String, storage: Schema.String })),
  closing: Schema.Boolean,
  pending: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["vzcreate", "vzstop", "vzdestroy", "qmcreate", "qmstop", "qmdestroy"]),
      task,
    }),
  ),
});
type Lease = typeof leaseSchema.Type;
const view = Schema.Struct({
  status: Schema.Literals(["absent", "creating", "starting", "ready", "stopped", "deleting"]),
  leaseId: Schema.NullOr(leaseId),
  vmid: Schema.NullOr(id),
  expiresAt: Schema.NullOr(Schema.String),
  ssh: Schema.NullOr(Schema.Struct({ host: Schema.String, port: Schema.Int, user: Schema.String })),
});
type View = typeof view.Type;
export const boxInputs = {
  createBox: Schema.Struct({ os, kind: Schema.optionalKey(Schema.Literals(["lxc", "vm"])) }),
  boxStatus: Schema.Struct({}),
  destroyBox: Schema.Struct({ leaseId }),
};
export const boxActions = {
  createBox: { input: Schema.Struct({ ...owner, ...boxInputs.createBox.fields }), output: view },
  boxStatus: { input: Schema.Struct(owner), output: view },
  destroyBox: { input: Schema.Struct({ ...owner, ...boxInputs.destroyBox.fields }), output: view },
};
const absent: View = { status: "absent", leaseId: null, vmid: null, expiresAt: null, ssh: null };
const describe = (lease: Lease, status: View["status"]): View => ({
  status,
  leaseId: lease.leaseId,
  vmid: lease.vmid,
  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(lease.expiresAt)),
  ssh:
    status === "ready" ? { host: lease.ipv4, port: 22, user: lease.vm ? "debian" : "root" } : null,
});
const hostname = (lease: Lease) => "p0-test-" + lease.leaseId;
const marker = (lease: Lease) =>
  "p0code temporary " + lease.leaseId + " expires " + lease.expiresAt;
const vmIdentity = (lease: Lease) => ({
  vmid: lease.vmid,
  ipv4: lease.ipv4,
  name: hostname(lease),
  description: marker(lease),
});

export const sshReady = (host: string) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.createConnection({ host, port: 22 });
    const finish = (ready: boolean) => {
      socket.destroy();
      resume(Effect.succeed(ready));
    };
    let banner = "";
    socket.on("data", (chunk: Buffer) => {
      banner += chunk.subarray(0, 256).toString("ascii");
      if (banner.includes("\n") || banner.length >= 255)
        finish(/^SSH-2\.0-[^\r\n]+\r?\n/.test(banner));
    });
    socket.once("error", () => finish(false));
    socket.once("end", () => finish(false));
    return Effect.sync(() => {
      socket.destroy();
    });
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }));

// Keep in-flight calls serialized across disable/re-enable as well as concurrent agent runs.
const exclusive = Semaphore.makeUnsafe(1).withPermits(1);
const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(leaseSchema)));
const flag = Schema.Union([Schema.Boolean, Schema.Literals([0, 1])]);
const identity = Schema.Struct({
  hostname: Schema.String,
  description: Schema.String,
  unprivileged: flag,
  ostype: Schema.String,
  net0: Schema.String,
  onboot: Schema.optionalKey(flag),
  protection: Schema.optionalKey(flag),
  lock: Schema.optionalKey(Schema.String),
});

export function makeTestBoxes(
  c: Config,
  storage: DeployProviderStorage,
  send: typeof fetch,
  nextId: Effect.Effect<string, PluginError>,
  probe: (host: string) => Effect.Effect<boolean>,
) {
  const boxes = c.testBoxes;
  const { request, create, progress } = makeProxmoxApi(c, send);
  const disabled = error("The owner has not configured Proxmox test boxes.");
  const mismatch = error(
    "Test box identity changed. Refusing to manage it. Check Proxmox manually.",
  );
  const read = Effect.gen(function* () {
    const value = yield* storage.get("test-boxes");
    if (Option.isNone(value)) return [];
    return yield* decode(value.value).pipe(
      Effect.mapError(() => error("Invalid Proxmox lease store. Check reserved IDs manually.")),
    );
  });
  const save = (leases: readonly Lease[]) => storage.set("test-boxes", JSON.stringify(leases));
  const free = (vmid: number) =>
    request("/cluster/nextid?vmid=" + vmid, Schema.Union([id, Schema.String])).pipe(
      Effect.map((value) => String(value) === String(vmid)),
    );
  const createBox = Effect.fn("proxmox.createBox")(function* ({
    threadId,
    os,
    kind,
  }: typeof boxActions.createBox.input.Type) {
    if (!boxes) return yield* disabled;
    const vms = kind === "vm" ? boxes.vms : undefined;
    if (kind === "vm" && (!vms || os !== "debian"))
      return yield* error("Test VMs require testBoxes.vms and os set to debian.");
    const leases = yield* read;
    if (leases.some((lease) => lease.threadId === threadId))
      return yield* error("This thread already has a lease. Check boxStatus().");
    const candidates = (vms?.slots ?? boxes.slots).filter(
      (s) => !leases.some((lease) => lease.vmid === s.vmid),
    );
    for (const { vmid, ipv4 } of candidates) {
      if (!(yield* free(vmid).pipe(Effect.orElseSucceed(() => false)))) continue;
      if (vms) yield* checkVmImage(request, vms.image, c.diskGiB);
      const lease: Lease = {
        vmid,
        ipv4,
        os,
        ...(vms ? { vm: { pool: boxes.pool, storage: c.storage } } : {}),
        threadId,
        origin: c.origin,
        node: c.node,
        leaseId: yield* nextId,
        expiresAt: (yield* Clock.currentTimeMillis) + boxes.ttlMinutes * 60000,
        closing: false,
        pending: null,
      };
      // A timeout may leave a running guest. Persist its unique marker before sending anything.
      yield* save([...leases, lease]);
      const upid = yield* vms
        ? createVm(request, c, boxes, vms.image, vmIdentity(lease))
        : create(vmid, os, {
            hostname: hostname(lease),
            description: marker(lease),
            pool: boxes.pool,
            net0: "name=eth0,bridge=" + boxes.bridge + ",ip=" + ipv4 + "/24,firewall=1",
            onboot: "0",
            "ssh-public-keys": boxes.publicKey,
          });
      yield* save([
        ...leases,
        { ...lease, pending: { kind: vms ? "qmcreate" : "vzcreate", task: upid } },
      ]);
      return describe(lease, "creating");
    }
    return yield* error("No free test box slot. Check reservations and Proxmox permissions.");
  }, exclusive);

  const reconcile = Effect.fn("proxmox.reconcileBox")(function* (
    input: { threadId: string; leaseId?: string } | { expire: string },
  ) {
    if (!boxes) return yield* disabled;
    const leases = yield* read;
    const lease = leases.find((entry) =>
      "expire" in input ? entry.leaseId === input.expire : entry.threadId === input.threadId,
    );
    if (!lease) return absent;
    if ("leaseId" in input && input.leaseId !== lease.leaseId)
      return yield* error("Stale test box lease.");
    const slots = lease.vm ? boxes.vms?.slots : boxes.slots;
    if (
      lease.origin !== c.origin ||
      lease.node !== c.node ||
      (lease.vm && (lease.vm.pool !== boxes.pool || lease.vm.storage !== c.storage)) ||
      !slots?.some((s) => s.vmid === lease.vmid && s.ipv4 === lease.ipv4)
    )
      return yield* mismatch;
    const remaining = leases.filter((entry) => entry !== lease);
    const forget = save(remaining).pipe(Effect.as(absent));
    const closing =
      lease.closing || "leaseId" in input || (yield* Clock.currentTimeMillis) >= lease.expiresAt;
    if ("expire" in input && !closing) return absent;
    const update = (pending: Lease["pending"]) =>
      save([...remaining, { ...lease, closing, pending }]);
    if (closing && !lease.closing) yield* update(lease.pending);
    if (lease.pending) {
      const { task, kind } = lease.pending;
      const parts = task.split(":");
      if (
        parts[1] !== c.node ||
        parts[5] !== kind ||
        parts[6] !== String(lease.vmid) ||
        !kind.startsWith(lease.vm ? "qm" : "vz")
      )
        return yield* mismatch;
      const result = yield* progress(task);
      if (result.status !== "stopped") return describe(lease, closing ? "deleting" : "creating");
      if ((kind === "vzdestroy" || kind === "qmdestroy") && result.exitstatus === "OK")
        return yield* forget;
      if (result.exitstatus !== "OK") {
        yield* save([...remaining, { ...lease, closing: true, pending: null }]);
        return yield* error(
          "Proxmox task failed. Cleanup will retry after ownership verification.",
        );
      }
      yield* update(null);
    }
    // Recover interrupted creates/deletes only when Proxmox positively confirms the ID is free.
    if (
      closing &&
      !lease.pending &&
      (yield* free(lease.vmid).pipe(Effect.orElseSucceed(() => false)))
    )
      return yield* forget;
    const base = (lease.vm ? "/qemu/" : "/lxc/") + lease.vmid;
    const { status } = yield* request(
      base + "/status/current",
      Schema.Struct({ status: Schema.String }),
    );
    if (lease.vm) {
      if (!(yield* ownsVm(request, c, boxes, vmIdentity(lease)))) return yield* mismatch;
    } else {
      const guest = yield* request(base + "/config?current=1", identity);
      const net = guest.net0.split(",");
      if (
        guest.hostname !== hostname(lease) ||
        guest.description.trim() !== marker(lease) ||
        !guest.unprivileged ||
        guest.onboot ||
        guest.protection ||
        guest.lock ||
        guest.ostype !== lease.os ||
        !net.includes("bridge=" + boxes.bridge) ||
        !net.includes("ip=" + lease.ipv4 + "/24") ||
        !net.includes("firewall=1")
      )
        return yield* mismatch;
    }
    if (closing) {
      if (status === "running") {
        const upid = yield* request(base + "/status/stop", task, new URLSearchParams());
        yield* update({ kind: lease.vm ? "qmstop" : "vzstop", task: upid });
      } else if (status === "stopped") {
        const upid = yield* request(base, task, "DELETE");
        yield* update({ kind: lease.vm ? "qmdestroy" : "vzdestroy", task: upid });
      } else return yield* error("Unexpected test box state. Check Proxmox.");
      return describe(lease, "deleting");
    }
    if (status !== "running") return describe(lease, "stopped");
    const interfaces = lease.vm
      ? []
      : yield* request(
          base + "/interfaces",
          Schema.Array(
            Schema.Struct({ name: Schema.String, inet: Schema.optionalKey(Schema.String) }),
          ),
        );
    const ready =
      (lease.vm ||
        interfaces.some((i) => i.name === "eth0" && i.inet?.split("/")[0] === lease.ipv4)) &&
      (yield* probe(lease.ipv4));
    if ((yield* Clock.currentTimeMillis) >= lease.expiresAt) return describe(lease, "deleting");
    return describe(lease, ready ? "ready" : "starting");
  }, exclusive);

  const sweep = Effect.gen(function* () {
    const leases = yield* exclusive(read);
    const now = yield* Clock.currentTimeMillis;
    const results = yield* Effect.forEach(
      leases.filter((lease) => lease.closing || now >= lease.expiresAt),
      (lease) => Effect.result(reconcile({ expire: lease.leaseId })),
    );
    if (results.some((result) => result._tag === "Failure"))
      return yield* error("Test box cleanup needs attention.");
  });
  return {
    actions: {
      createBox,
      boxStatus: ({ threadId }: typeof boxActions.boxStatus.input.Type) => reconcile({ threadId }),
      destroyBox: ({ threadId, leaseId }: typeof boxActions.destroyBox.input.Type) =>
        reconcile({ threadId, leaseId }),
    },
    sweep,
  };
}
