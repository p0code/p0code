// @effect-diagnostics nodeBuiltinImport:off -- Run the real setup script against fake Proxmox commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { lxcActions, makeLxcActions, parseConfig, readConfig } from "./proxmox.ts";
import { makeTestBoxes } from "./proxmoxBoxes.ts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
const image = "p0-templates:import/debian-13-genericcloud-amd64.raw";
const vmSlot = { vmid: 451, ipv4: "10.80.0.30" };
const vmConfig = parseConfig(
  JSON.stringify({
    ...config,
    testBoxes: { ...boxes, vms: { image, slots: [vmSlot] } },
  }),
);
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
    { vms: { image, slots: [{ ...vmSlot, vmid: slot.vmid }] } },
    { vms: { image, slots: [{ ...vmSlot, ipv4: slot.ipv4 }] } },
    { vms: { image: "local-lvm:import/debian-test.raw", slots: [vmSlot] } },
    { vms: { image: "local:import/debian-test.raw,cache=unsafe", slots: [vmSlot] } },
    { bridge: config.bridge },
    { pool: config.pool },
    { ttlMinutes: 0 },
    { ttlMinutes: 121 },
  ])
    expect(() =>
      parseConfig(JSON.stringify({ ...config, testBoxes: { ...boxes, ...patch } })),
    ).toThrow("Invalid Proxmox");
});

function fixture(vm = false) {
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
    pool: boxes.pool,
    imageBytes: 2 ** 30,
    body: {} as Record<string, string>,
    guest: {} as Record<string, unknown>,
    address: slot.ipv4,
    probes: [] as string[],
    changes: [] as string[],
    calls: [] as string[],
  };
  const upid = (kind: string) => task.replace("vzcreate:301", kind + (vm ? ":451" : ":401"));
  const base = vm ? "nodes/pve/qemu/451" : "nodes/pve/lxc/401";
  const send: typeof fetch = async (url, init) => {
    const path = String(url).split("/api2/json/")[1];
    state.calls.push(init?.method + " " + path);
    const reply = (data: unknown) => Response.json({ data });
    if (path === "cluster/nextid?vmid=" + (vm ? "451" : "401"))
      return state.occupied ? new Response(null, { status: 400 }) : reply(vm ? 451 : "401");
    if (path === "nodes/pve/storage/p0-templates/content?content=import")
      return reply([{ volid: image, size: state.imageBytes }]);
    if (path === "cluster/resources?type=vm")
      return reply([{ vmid: 451, node: "pve", pool: state.pool, type: "qemu" }]);
    if (path === "nodes/pve/qemu" && init?.method === "POST") {
      state.changes.push("create");
      state.body = Object.fromEntries(new URLSearchParams(String(init.body)));
      state.guest = {
        ...state.body,
        onboot: 0,
        scsi0: "local-lvm:vm-451-disk-0,size=1G",
        ide2: "local-lvm:vm-451-cloudinit,media=cdrom",
      };
      state.stopped = false;
      state.occupied = true;
      return reply(upid("qmcreate"));
    }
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
    if (path === base + "/status/current")
      return reply({ status: state.stopped ? "stopped" : "running" });
    if (path === base + (vm ? "/config" : "/config?current=1")) return reply(state.guest);
    if (path === "nodes/pve/lxc/401/interfaces")
      return reply([{ name: "eth0", inet: state.address + "/24" }]);
    if (path === base + "/status/stop" && init?.method === "POST") {
      state.changes.push("stop");
      state.stopped = true;
      return reply(upid(vm ? "qmstop" : "vzstop"));
    }
    if (path === base && init?.method === "DELETE") {
      state.changes.push("delete");
      state.occupied = false;
      return reply(upid(vm ? "qmdestroy" : "vzdestroy"));
    }
    return new Response(null, { status: 500 });
  };
  const start = (c = vm ? vmConfig : enabled) =>
    makeTestBoxes(c, storage, send, Effect.succeed(leaseId), (host) =>
      Effect.sync(() => {
        state.probes.push(host);
        return state.ready;
      }),
    );
  return { state, start, send };
}

const createVm = { ...owner, kind: "vm", os: "debian" } as const;
it.effect(
  "leases Debian VMs in separate slots, expires them across restarts and reuses freed slots",
  () =>
    Effect.gen(function* () {
      const { state, start } = fixture(true);
      const { actions } = start();
      yield* Effect.flip(start(enabled).actions.createBox(createVm));
      yield* Effect.flip(actions.createBox({ ...createVm, os: "alpine" }));
      expect(state.calls).toEqual([]);
      state.imageBytes = 9 * 2 ** 30;
      yield* Effect.flip(actions.createBox(createVm));
      expect(state.changes).toEqual([]);
      state.imageBytes = 2 ** 30;
      expect(yield* actions.createBox(createVm)).toMatchObject({ vmid: 451, status: "creating" });
      yield* Effect.flip(actions.createBox(create));
      expect(state.body).toMatchObject({
        name: "p0-test-" + leaseId,
        pool: boxes.pool,
        vmid: "451",
        scsi0: "local-lvm:0,import-from=" + image,
        ide2: "local-lvm:cloudinit,media=cdrom",
        net0: "virtio,bridge=vmbr2,firewall=1",
        ipconfig0: "ip=10.80.0.30/24",
        sshkeys: encodeURIComponent(boxes.publicKey),
        ciuser: "debian",
        onboot: "0",
        cores: "2",
        memory: "512",
        start: "1",
      });
      expect(state.body).not.toHaveProperty("force");
      state.ready = true;
      expect(yield* actions.boxStatus(owner)).toMatchObject({
        status: "ready",
        ssh: { host: vmSlot.ipv4, port: 22, user: "debian" },
      });
      const restarted = start();
      yield* TestClock.adjust("5 minutes");
      yield* restarted.sweep;
      yield* restarted.sweep;
      yield* restarted.sweep;
      expect(state.changes).toEqual(["create", "stop", "delete"]);
      expect((yield* restarted.actions.createBox({ ...createVm, ...other })).vmid).toBe(451);
    }),
);
it.effect("refuses to stop or delete a VM after pool, storage or ownership drift", () =>
  Effect.gen(function* () {
    const { state, start } = fixture(true);
    const { actions, sweep } = start();
    yield* actions.createBox(createVm);
    state.pool = "somewhere-else";
    yield* Effect.flip(actions.destroyBox(destroy));
    expect(state.changes).toEqual(["create"]);
    state.pool = boxes.pool;
    yield* sweep;
    const original = state.guest;
    for (const patch of [
      { description: "foreign" },
      { scsi0: "local-lvm:vm-304-disk-0" },
      { scsi1: "main:vm-451-disk-1" },
      { net0: "virtio,bridge=vmbr1,firewall=1" },
      { protection: 1 },
    ]) {
      state.guest = { ...original, ...patch };
      yield* Effect.flip(sweep);
    }
    expect(state.changes).toEqual(["create", "stop"]);
  }),
);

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

it.effect("says how to set up a missing config and which settings are wrong, without values", () =>
  Effect.gen(function* () {
    const missing = yield* Effect.flip(readConfig("/nonexistent/config.json"));
    expect(missing.message).toContain("not set up yet. Create /nonexistent/config.json.");
    expect(missing.message).toContain("docs/proxmox/README.md");
    const { node: _node, ...rest } = config;
    expect(() => parseConfig(JSON.stringify({ ...rest, token: "secret value" }))).toThrow(
      /settings: token, node\.$/,
    );
  }),
);

// Stands in for pveum and pvesh. Keeps users, ACLs and pools in state.json.
const fakeProxmox = `
const fs = require("node:fs");
const [file, tool, ...args] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const out = (v) => console.log(JSON.stringify(v));
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
if (tool === "pvesh") {
  const path = args[1];
  const id = path.split("/").pop();
  if (path === "/cluster/nextid") {
    if (s.taken.includes(opt("--vmid"))) { console.error("already in use"); process.exit(2); }
    out(opt("--vmid"));
  } else if (path === "/access/roles") out(Object.entries(s.roles).map(([roleid, privs]) => ({ roleid, privs })));
  else if (path === "/access/acl") out(s.acl);
  else if (path === "/access/users") out(Object.keys(s.users).map((userid) => ({ userid })));
  else if (path.startsWith("/access/users/")) out(s.users[id]);
  else if (path === "/pools") out(Object.keys(s.pools).map((poolid) => ({ poolid })));
  else if (path.startsWith("/pools/")) out({ members: s.pools[id].map((vmid) => ({ vmid })) });
  else if (path === "/nodes") out(s.nodes.map((node) => ({ node })));
  else if (path.startsWith("/storage/")) out(s.storage[id]);
  else if (path.endsWith("/content")) out(s.volumes[path.split("/")[4]]);
  else if (path.endsWith("/network")) out(s.bridges);
  else if (path === "/cluster/sdn/vnets") out([]);
  else { console.error("unexpected " + path); process.exit(2); }
  process.exit();
}
const key = args.slice(0, args[1] === "token" ? 3 : 2).join(" ");
if (key === "user token permissions") { console.log("ACL"); process.exit(); }
s.changes.push(args.join(" "));
const dropAcl = (test) => { s.acl = s.acl.filter((a) => !test(a)); };
if (key === "role add" || key === "role modify") s.roles[args[2]] = opt("--privs");
else if (key === "role delete") delete s.roles[args[2]];
else if (key === "pool add") s.pools[args[2]] = [];
else if (key === "user add") s.users[args[2]] = { tokens: {} };
else if (key === "user delete") { delete s.users[args[2]]; dropAcl((a) => a.ugid === args[2]); }
else if (key === "user token delete") {
  delete s.users[args[3]].tokens[args[4]];
  dropAcl((a) => a.ugid === args[3] + "!" + args[4]);
} else if (key === "user token add") {
  s.users[args[3]].tokens[args[4]] = { privsep: Number(opt("--privsep")) };
  s.issued += 1;
  out({ "full-tokenid": args[3] + "!" + args[4], info: {}, value: s.brokenToken ? null : "secret-" + s.issued });
} else if (key === "acl modify") {
  const type = opt("--users") ? "user" : "token";
  s.acl.push({ path: args[2], type, ugid: opt("--" + type + "s"), roleid: opt("--roles"), propagate: Number(opt("--propagate")) });
} else { console.error("unexpected " + args.join(" ")); process.exit(2); }
fs.writeFileSync(file, JSON.stringify(s));
`;

const setupDir = NodePath.resolve(import.meta.dirname, "../../../../docs/proxmox");
const host = {
  taken: ["100"],
  roles: { Administrator: "Sys.Modify" } as Record<string, string>,
  acl: [] as Array<{
    path: string;
    type: string;
    ugid: string;
    roleid: string;
    propagate: number;
  }>,
  users: { "root@pam": {} } as Record<
    string,
    { groups?: string[]; tokens?: Record<string, { privsep: number }> }
  >,
  pools: { production: [100] } as Record<string, number[]>,
  nodes: ["pve"],
  storage: {
    "p0-guests": { content: "images,rootdir" },
    "p0-templates": { content: "vztmpl,iso,import" },
  } as Record<string, { content: string; nodes?: string }>,
  volumes: {
    "p0-guests": [] as Array<{ volid: string; vmid?: number }>,
    "p0-templates": [
      { volid: image, size: 2 ** 30 },
      { volid: "p0-templates:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst" },
      { volid: "p0-templates:vztmpl/alpine-3.22-default_20250617_amd64.tar.xz" },
    ],
  },
  bridges: [
    { iface: "vmbr1", type: "bridge", bridge_vlan_aware: 0 },
    { iface: "vmbr2", type: "bridge", bridge_vlan_aware: 0 },
  ],
  issued: 0,
  brokenToken: false,
  changes: [] as string[],
};
type Host = typeof host;

function setupHost(change: (state: Host) => void = () => {}, vmSlots = "") {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p0-proxmox-"));
  const file = NodePath.join(dir, "state.json");
  const conf = NodePath.join(dir, "setup.conf");
  const output = NodePath.join(dir, "out/config.json");
  const bin = NodePath.join(dir, "bin");
  const read = (): Host => JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const edit = (update: (state: Host) => void) => {
    const state = read();
    update(state);
    NodeFS.writeFileSync(file, JSON.stringify(state));
  };
  NodeFS.writeFileSync(file, JSON.stringify(host));
  edit(change);
  NodeFS.writeFileSync(
    conf,
    NodeFS.readFileSync(NodePath.join(setupDir, "setup.conf.example"), "utf8")
      .replaceAll("ed25519 REPLACE", "ed25519 AAAAC3Nz p0code")
      .replace("VM_SLOTS=", "VM_SLOTS=" + vmSlots)
      .replace("VM_IMAGE=", "VM_IMAGE=" + (vmSlots ? image : "")),
  );
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(dir, "fake.cjs"), fakeProxmox);
  const fake = (tool: string) =>
    `exec "${process.execPath}" "${dir}/fake.cjs" "${file}" ${tool} "$@"`;
  for (const [tool, command] of [
    ["pveum", fake("pveum")],
    ["pvesh", fake("pvesh")],
    ["pveversion", "echo pve-manager/9.0.3/abc"],
    ["id", "echo 0"],
  ] as const)
    NodeFS.writeFileSync(NodePath.join(bin, tool), `#!/bin/sh\n${command}\n`, { mode: 0o755 });
  const run = (mode: string) =>
    new Promise<{ ok: boolean; text: string }>((resolve) => {
      // -x proves the script stops a traced shell from printing the token.
      NodeChildProcess.execFile(
        "bash",
        ["-x", NodePath.join(setupDir, "setup.sh"), mode, conf],
        {
          env: {
            ...process.env,
            PATH: bin + NodePath.delimiter + process.env.PATH,
            P0CODE_PROXMOX_OUT: NodePath.dirname(output),
          },
        },
        (failure, stdout, stderr) => resolve({ ok: failure === null, text: stdout + stderr }),
      );
    });
  return {
    run,
    read,
    edit,
    output,
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

const grants = (state: Host, ugid: string) =>
  state.acl
    .filter((a) => a.ugid === ugid)
    .map((a) => [a.path, a.roleid, a.propagate].join(" "))
    .toSorted();

// Each step starts many short processes.
const setupTest = { skip: HostProcess.Platform.defaultValue() === "win32", timeout: 60_000 };
it.concurrent(
  "sets up only the scoped rights, keeps the token private and can be repeated",
  setupTest,
  async () => {
    using setup = setupHost(undefined, "451=10.80.0.30");
    const plan = await setup.run("plan");
    expect(plan).toMatchObject({ ok: true });
    expect(setup.read()).toEqual(host);
    expect(NodeFS.existsSync(setup.output)).toBe(false);

    const applied = await setup.run("apply");
    expect(applied).toMatchObject({ ok: true });
    const state = setup.read();
    const expected = [
      "/pool/p0-apps P0codeGuest 0",
      "/pool/p0-tests P0codeGuest 0",
      "/pool/p0-tests P0codeTestVM 0",
      "/sdn/zones/localnetwork/vmbr1 P0codeNetwork 0",
      "/sdn/zones/localnetwork/vmbr2 P0codeNetwork 0",
      "/storage/p0-guests P0codeStorage 0",
      "/storage/p0-templates P0codeTemplate 0",
    ];
    expect(grants(state, "p0code@pve")).toEqual(expected);
    expect(grants(state, "p0code@pve!automation")).toEqual(expected);
    expect(state.acl).toHaveLength(expected.length * 2);
    expect(state.users["p0code@pve"]?.tokens).toEqual({ automation: { privsep: 1 } });
    const { Administrator: _builtin, ...roles } = state.roles;
    expect(Object.values(roles).join(",").split(",").toSorted()).toEqual([
      "Datastore.AllocateSpace",
      "Datastore.Audit",
      "Pool.Audit",
      "SDN.Use",
      "VM.Allocate",
      "VM.Audit",
      "VM.Config.CDROM",
      "VM.Config.CPU",
      "VM.Config.Cloudinit",
      "VM.Config.Disk",
      "VM.Config.HWType",
      "VM.Config.Memory",
      "VM.Config.Network",
      "VM.Config.Options",
      "VM.PowerMgmt",
    ]);
    const written = parseConfig(NodeFS.readFileSync(setup.output, "utf8"));
    expect(written).toMatchObject({
      token: "p0code@pve!automation=secret-1",
      pool: "p0-apps",
      ids: [301, 302],
      testBoxes: {
        pool: "p0-tests",
        slots: [{ vmid: 401, ipv4: "10.80.0.20" }, { vmid: 402 }],
        vms: { image, slots: [vmSlot] },
      },
    });
    expect(NodeFS.statSync(setup.output).mode & 0o777).toBe(0o600);
    expect(applied.text + state.changes.join()).not.toContain("secret-1");

    // Created guests in the reserved slots do not block a repeat, and nothing changes.
    setup.edit((s) => {
      s.pools["p0-apps"] = [301];
      s.taken.push("301");
      s.volumes["p0-guests"] = [{ volid: "p0-guests:vm-301-disk-0", vmid: 301 }];
    });
    expect(await setup.run("apply")).toMatchObject({ ok: true });
    expect(setup.read().changes).toEqual(state.changes);

    const rotated = await setup.run("rotate");
    expect(rotated).toMatchObject({ ok: true });
    expect(grants(setup.read(), "p0code@pve!automation")).toEqual(expected);
    expect(parseConfig(NodeFS.readFileSync(setup.output, "utf8")).token).toContain("=secret-2");
    expect(rotated.text).not.toContain("secret-2");

    expect(await setup.run("remove")).toMatchObject({ ok: true });
    const removed = setup.read();
    expect(removed).toMatchObject({ acl: [], users: host.users, roles: host.roles });
    expect(removed.pools).toEqual({ ...host.pools, "p0-apps": [301], "p0-tests": [] });
    expect(NodeFS.existsSync(setup.output)).toBe(false);
  },
);

it.concurrent(
  "refuses anything shared with other guests before changing the host",
  setupTest,
  async () => {
    const stale = { path: "/", type: "user", ugid: "p0code@pve", roleid: "PVEAdmin", propagate: 1 };
    const refusals: Array<[string, (state: Host) => void]> = [
      ["contains 100", (s) => void (s.pools["p0-apps"] = [100])],
      ["301 is taken", (s) => void s.taken.push("301")],
      ["unrelated guest 100", (s) => void s.volumes["p0-guests"].push({ volid: "x", vmid: 100 })],
      ["also holds 'backup'", (s) => void (s.storage["p0-templates"]!.content += ",backup")],
      ["passes VLAN tags", (s) => void (s.bridges[0]!.bridge_vlan_aware = 1)],
      ["passes VLAN tags", (s) => void (s.bridges[1]!.type = "OVSBridge")],
      ["This is a cluster", (s) => void s.nodes.push("pve2")],
      ["is in a group", (s) => void (s.users["p0code@pve"] = { groups: ["admins"] })],
      [
        "unrestricted token",
        (s) => void (s.users["p0code@pve"] = { tokens: { automation: { privsep: 0 } } }),
      ],
      [
        "has a grant these settings do not allow",
        (s) => {
          s.users["p0code@pve"] = {};
          s.acl.push(stale);
        },
      ],
      [
        "granted to someone else",
        (s) => void s.acl.push({ ...stale, ugid: "bob@pve", roleid: "P0codeGuest" }),
      ],
    ];
    await Promise.all(
      refusals.map(async ([message, change]) => {
        using setup = setupHost(change);
        const result = await setup.run("apply");
        expect(result.text).toContain(message);
        expect(result.ok).toBe(false);
        expect(setup.read().changes).toEqual([]);
      }),
    );
  },
);

it.concurrent("deletes a token whose secret could not be saved", setupTest, async () => {
  using setup = setupHost((s) => void (s.brokenToken = true));
  expect(await setup.run("apply")).toMatchObject({ ok: false });
  expect(setup.read().users["p0code@pve"]?.tokens).toEqual({});
  expect(NodeFS.readdirSync(NodePath.dirname(setup.output))).toEqual([]);
});

it.concurrent(
  "checks VM slots and image size before granting VM permissions",
  setupTest,
  async () => {
    using duplicate = setupHost(undefined, "451=10.80.0.20");
    expect((await duplicate.run("apply")).text).toContain("Duplicate test slot address");
    expect(duplicate.read().changes).toEqual([]);
    using oversized = setupHost((state) => {
      state.volumes["p0-templates"][0]!.size = 9 * 2 ** 30;
    }, "451=10.80.0.30");
    expect((await oversized.run("apply")).text).toContain("larger than DISK_GIB");
    expect(oversized.read().changes).toEqual([]);
  },
);
