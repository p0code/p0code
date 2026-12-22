import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { lxcActions, makeLxcActions, parseConfig } from "./proxmox.ts";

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
