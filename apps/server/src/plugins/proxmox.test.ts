import { lxcActions, makeLxcActions, parseConfig } from "./proxmox.ts";
import { makeTestBoxes } from "./proxmoxBoxes.ts";
import { expect, it } from "@effect/vitest";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const config = parseConfig(
  JSON.stringify({
    origin: "https://pve.example:8006",
    token: "deploy@pve!lxc=placeholder",
    node: "pve",
    storage: "local-lvm",
    bridge: "vmbr1",
    pool: "apps",
    ids: [301],
    debian: "local:vztmpl/debian-13-standard.tar.zst",
    alpine: "local:vztmpl/alpine-3.22-default.tar.xz",
    publicKey: "ssh-ed25519 AAAA",
    cores: 2,
    memoryMiB: 512,
    diskGiB: 8,
  }),
);
const task = "UPID:pve:1234:ABCD:1234:vzcreate:301:deploy@pve!lxc:";
const isGuest = Schema.is(lxcActions.create.input);
it.effect.each(["alpine", "debian"] as const)("creates a bounded %s LXC", (os) =>
  Effect.gen(function* () {
    const actions = makeLxcActions(config, async (url, init) => {
      expect(String(url)).toBe("https://pve.example:8006/api2/json/nodes/pve/lxc");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const body = new URLSearchParams(String(init?.body));
      expect(Object.fromEntries(body)).toEqual({
        vmid: "301",
        hostname: "web",
        pool: "apps",
        ostemplate: config[os],
        rootfs: "local-lvm:8",
        cores: "2",
        memory: "512",
        swap: "0",
        net0: "name=eth0,bridge=vmbr1,ip=dhcp,firewall=1",
        unprivileged: "1",
        start: "1",
        onboot: "1",
        "ssh-public-keys": config.publicKey,
      });
      return Response.json({ data: task });
    });
    expect(yield* actions.create({ os, vmid: 301, hostname: "web" })).toEqual({
      vmid: 301,
      task,
    });
  }),
);
it.effect("checks task completion and reads only eth0", () =>
  Effect.gen(function* () {
    const actions = makeLxcActions(config, async (url) =>
      Response.json({
        data: String(url).endsWith("/interfaces")
          ? [
              { name: "lo", inet: "127.0.0.1/8" },
              { name: "eth0", inet: "10.0.0.5/24" },
            ]
          : String(url).endsWith("/current")
            ? { status: "running" }
            : { status: "stopped", exitstatus: "OK" },
      }),
    );
    expect(yield* actions.progress({ task })).toEqual({ status: "stopped", exit: "OK" });
    expect(yield* actions.status({ vmid: 301 })).toEqual({
      status: "running",
      addresses: ["10.0.0.5"],
    });
  }),
);
it.effect("refuses foreign slots and tasks before contacting the host", () =>
  Effect.gen(function* () {
    let calls = 0;
    const actions = makeLxcActions(config, async () => {
      calls++;
      return Response.json({});
    });
    yield* Effect.flip(actions.create({ os: "debian", vmid: 302, hostname: "web" }));
    yield* Effect.flip(actions.progress({ task: task.replace("vzcreate", "vzdestroy") }));
    expect(calls).toBe(0);
  }),
);
it("rejects unsafe inputs", () => {
  for (const patch of [
    { origin: "http://host" },
    { origin: "https://user:password@host" },
    { bridge: "vmbr0,tag=4" },
    { ids: [] },
    { debian: "other:iso/file" },
  ]) {
    expect(() => parseConfig(JSON.stringify({ ...config, ...patch }))).toThrow("Invalid Proxmox");
  }
  expect(isGuest({ vmid: 301, os: "debian", hostname: "a/b" })).toBe(false);
});
it.effect("does not echo upstream errors or credentials", () =>
  Effect.gen(function* () {
    const actions = makeLxcActions(config, async () => new Response(config.token, { status: 403 }));
    const failure = yield* Effect.flip(actions.status({ vmid: 301 }));
    expect(failure.message).toContain("403");
    expect(failure.message).not.toContain(config.token);
  }),
);

const slot = { vmid: 401, ipv4: "10.80.0.20" };
const boxes = {
  pool: "tmp",
  bridge: "vmbr2",
  publicKey: "ssh-ed25519 BBBB",
  ttlMinutes: 5,
  slots: [slot],
};
const enabled = parseConfig(JSON.stringify({ ...config, testBoxes: boxes }));
const leaseId = "7a5e0b83-b527-4df7-92a2-97d1ad40d642";
const owner = { threadId: "thread-a" };
const create = { ...owner, os: "alpine" } as const;
const destroy = { ...owner, leaseId };
const other = { threadId: "thread-b" };

it("keeps test slots and their network separate and limits TTL", () => {
  for (const patch of [
    { slots: [{ ...slot, vmid: 301 }] },
    { slots: [slot, { ...slot, vmid: 402 }] },
    { slots: [{ ...slot, ipv4: "127.0.0.1" }] },
    { slots: [{ ...slot, ipv4: "10.0.0.2,gw=1" }] },
    { bridge: config.bridge },
    { pool: config.pool },
    { ttlMinutes: 0 },
    { ttlMinutes: 121 },
  ])
    expect(() =>
      parseConfig(JSON.stringify({ ...config, testBoxes: { ...boxes, ...patch } })),
    ).toThrow("Invalid Proxmox");
});

function fixture() {
  let stored: string | undefined;
  const storage: DeployProviderStorage = {
    get: () => Effect.sync(() => Option.fromUndefinedOr(stored)),
    set: (_, value) =>
      Effect.sync(() => {
        stored = value;
      }),
    remove: () =>
      Effect.sync(() => {
        stored = undefined;
      }),
  };
  const state = {
    occupied: false,
    stopped: false,
    taskRunning: false,
    ready: false,
    loseResponse: false,
    body: {} as Record<string, string>,
    guest: {} as Record<string, unknown>,
    address: slot.ipv4,
    probes: [] as string[],
    changes: [] as string[],
    calls: [] as string[],
  };
  const upid = (kind: string) => task.replace("vzcreate:301", kind + ":401");
  const send: typeof fetch = async (url, init) => {
    const path = String(url).split("/api2/json/")[1];
    state.calls.push(init?.method + " " + path);
    const reply = (data: unknown) => Response.json({ data });
    if (path === "cluster/nextid?vmid=401")
      return state.occupied ? new Response(null, { status: 400 }) : reply("401");
    if (path === "nodes/pve/lxc" && init?.method === "POST") {
      state.changes.push("create");
      const body = Object.fromEntries(new URLSearchParams(String(init.body)));
      state.body = body;
      state.guest = { ...body, ostype: "alpine", unprivileged: 1, onboot: 0 };
      state.occupied = true;
      if (state.loseResponse) throw new Error("secret");
      return reply(upid("vzcreate"));
    }
    if (path?.startsWith("nodes/pve/tasks/"))
      return reply(
        state.taskRunning ? { status: "running" } : { status: "stopped", exitstatus: "OK" },
      );
    if (path === "nodes/pve/lxc/401/status/current")
      return reply({ status: state.stopped ? "stopped" : "running" });
    if (path === "nodes/pve/lxc/401/config?current=1") return reply(state.guest);
    if (path === "nodes/pve/lxc/401/interfaces")
      return reply([{ name: "eth0", inet: state.address + "/24" }]);
    if (path === "nodes/pve/lxc/401/status/stop" && init?.method === "POST") {
      state.changes.push("stop");
      state.stopped = true;
      return reply(upid("vzstop"));
    }
    if (path === "nodes/pve/lxc/401" && init?.method === "DELETE") {
      state.changes.push("delete");
      state.occupied = false;
      return reply(upid("vzdestroy"));
    }
    return new Response(null, { status: 500 });
  };
  const start = (c = enabled) =>
    makeTestBoxes(c, storage, send, Effect.succeed(leaseId), (host) =>
      Effect.sync(() => {
        state.probes.push(host);
        return state.ready;
      }),
    );
  return { state, start, send };
}

it.effect("never uses deployment IDs for test boxes or occupied test IDs for deployment", () =>
  Effect.gen(function* () {
    const { state, start, send } = fixture();
    yield* Effect.flip(start(config).actions.createBox(create));
    const deployment = makeLxcActions(enabled, send);
    yield* Effect.flip(deployment.status({ vmid: 401 }));
    yield* Effect.flip(deployment.create({ vmid: 401, os: "debian", hostname: "web" }));
    expect(state.calls).toEqual([]);
    state.occupied = true;
    yield* Effect.flip(start().actions.createBox(create));
    expect(state.calls).toEqual(["GET cluster/nextid?vmid=401"]);
  }),
);

it.effect(
  "leases once, checks SSH readiness only on the assigned address and releases only after task success",
  () =>
    Effect.gen(function* () {
      const { state, start } = fixture();
      const { actions } = start();
      const results = yield* Effect.all([actions.createBox(create), actions.createBox(create)], {
        mode: "result",
        concurrency: 2,
      });
      expect(results.filter((r) => r._tag === "Success")).toHaveLength(1);
      expect(state.changes).toEqual(["create"]);
      expect(state.body).toMatchObject({
        unprivileged: "1",
        onboot: "0",
        start: "1",
        vmid: "401",
        pool: "tmp",
        hostname: "p0-test-" + leaseId,
        ostemplate: config.alpine,
        net0: "name=eth0,bridge=vmbr2,ip=10.80.0.20/24,firewall=1",
        "ssh-public-keys": boxes.publicKey,
      });
      expect(state.guest).not.toHaveProperty("force");
      expect((yield* actions.boxStatus(other)).status).toBe("absent");
      expect((yield* actions.destroyBox({ ...other, leaseId })).status).toBe("absent");
      yield* Effect.flip(
        actions.destroyBox({ ...owner, leaseId: "b1040567-d710-4ced-8013-3b49cdaf8c3f" }),
      );
      expect(state.calls).toHaveLength(2);
      state.taskRunning = true;
      expect((yield* actions.boxStatus(owner)).status).toBe("creating");
      state.taskRunning = false;
      state.address = "10.80.0.21";
      expect((yield* actions.boxStatus(owner)).ssh).toBeNull();
      expect(state.probes).toEqual([]);
      state.address = slot.ipv4;
      expect((yield* actions.boxStatus(owner)).status).toBe("starting");
      state.ready = true;
      expect(yield* actions.boxStatus(owner)).toMatchObject({
        leaseId,
        status: "ready",
        ssh: { host: slot.ipv4, user: "root", port: 22 },
      });
      expect((yield* actions.destroyBox(destroy)).status).toBe("deleting");
      expect(state.changes).toEqual(["create", "stop"]);
      yield* actions.boxStatus(owner);
      state.taskRunning = true;
      yield* Effect.flip(actions.createBox({ ...create, ...other }));
      expect((yield* actions.boxStatus(owner)).status).toBe("deleting");
      state.taskRunning = false;
      expect((yield* actions.boxStatus(owner)).status).toBe("absent");
      expect(state.changes).toEqual(["create", "stop", "delete"]);
    }),
);

it.effect("recovers a lost create response after restart and expires the verified guest", () =>
  Effect.gen(function* () {
    const { state, start } = fixture();
    state.loseResponse = true;
    expect((yield* Effect.flip(start().actions.createBox(create))).message).not.toContain("secret");
    const restarted = start();
    yield* Effect.flip(restarted.actions.createBox(create));
    yield* restarted.sweep;
    expect(state.changes).toEqual(["create"]);
    yield* TestClock.adjust("5 minutes");
    yield* restarted.sweep;
    yield* restarted.sweep;
    yield* restarted.sweep;
    expect(state.changes).toEqual(["create", "stop", "delete"]);
    expect((yield* restarted.actions.boxStatus(owner)).status).toBe("absent");
  }),
);

it.effect(
  "refuses a changed marker before stop and a replaced guest after stop, including on automatic retry",
  () =>
    Effect.gen(function* () {
      const { state, start } = fixture();
      const { actions, sweep } = start();
      yield* actions.createBox(create);
      const marker = state.guest.description;
      state.guest.description = "permanent guest";
      yield* Effect.flip(actions.destroyBox(destroy));
      expect(state.changes).toEqual(["create"]);
      state.guest.description = marker;
      yield* sweep;
      expect(state.changes).toEqual(["create", "stop"]);
      state.guest.hostname = "replacement";
      yield* Effect.flip(sweep);
      yield* Effect.flip(actions.destroyBox(destroy));
      expect(state.changes).toEqual(["create", "stop"]);
    }),
);
