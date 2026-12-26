import { expect, it } from "@effect/vitest";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeTestVms, testVmConfig } from "./testVm.ts";

const config = Schema.decodeSync(testVmConfig)({
  serverType: "cx23",
  image: "ubuntu-24.04",
  location: "fsn1",
  ttlMinutes: 5,
  maxCreatesPerDay: 1,
  allowPaidCreation: true,
  token: "x".repeat(64),
  sshKeyId: 11,
  firewallId: 12,
});
const key = "79ca4516-d8d1-4025-9448-cad79e40432a";
const vm = {
  id: 42,
  name: "p0-test-" + key,
  labels: { "p0-test-vm": key },
  status: "running",
  public_net: { ipv4: { ip: "192.0.2.4" } },
};
const owner = { threadId: "thread-A" };
const create = { ...owner, acceptCharges: true } as const;
const storage = (): DeployProviderStorage => {
  let stored: string | undefined;
  return {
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
};

it("requires owner approval, bounded lifetime and a firewall", () => {
  for (const patch of [
    { allowPaidCreation: false },
    { ttlMinutes: 0 },
    { ttlMinutes: 121 },
    { maxCreatesPerDay: 100 },
    { firewallId: undefined },
  ])
    expect(Schema.is(testVmConfig)({ ...config, ...patch })).toBe(false);
});

it.effect("reserves the only slot before creation and confirms deletion before releasing it", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    let deleted = false;
    const { actions } = yield* makeTestVms(
      config,
      storage(),
      async (url, init) => {
        calls.push(String(init?.method));
        if (init?.method === "POST") {
          expect(String(url)).toBe("https://api.hetzner.cloud/v1/servers");
          expect(init.redirect).toBe("error");
          expect(JSON.parse(String(init.body))).toEqual({
            name: vm.name,
            labels: vm.labels,
            server_type: config.serverType,
            image: config.image,
            location: config.location,
            ssh_keys: [11],
            firewalls: [{ firewall: 12 }],
            start_after_create: true,
            public_net: { enable_ipv4: true, enable_ipv6: false },
          });
          return Response.json({ server: vm, root_password: "sensitive" });
        }
        expect(String(url)).toBe("https://api.hetzner.cloud/v1/servers/42");
        if (init?.method === "DELETE") {
          deleted = true;
          return Response.json({ action: { id: 1 } });
        }
        return deleted ? new Response(null, { status: 404 }) : Response.json({ server: vm });
      },
      Effect.succeed(key),
    );
    const results = yield* Effect.all([actions.create(create), actions.create(create)], {
      mode: "result",
      concurrency: 2,
    });
    expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
    expect(calls).toEqual(["POST"]);
    yield* Effect.flip(actions.destroy({ threadId: "other", id: 42 }));
    yield* Effect.flip(actions.status({ threadId: "other" }));
    expect(calls).toEqual(["POST"]);
    yield* Effect.flip(actions.destroy({ ...owner, id: 77 }));
    expect(yield* actions.status(owner)).toMatchObject({ ipv4: "192.0.2.4", id: 42 });
    expect(yield* actions.destroy({ ...owner, id: 42 })).toMatchObject({ status: "deleting" });
    yield* Effect.flip(actions.create(create));
    expect(yield* actions.status(owner)).toMatchObject({ status: "absent" });
    expect((yield* Effect.flip(actions.create(create))).message).toContain("Daily");
    expect(calls).toEqual(["POST", "GET", "GET", "GET", "DELETE", "GET"]);
  }),
);

it.effect(
  "recovers an uncertain paid request across restart and reaps only the matching VM at expiry",
  () =>
    Effect.gen(function* () {
      const store = storage();
      const first = yield* makeTestVms(
        config,
        store,
        async () => {
          throw new Error(config.token);
        },
        Effect.succeed(key),
      );
      const failure = yield* Effect.flip(first.actions.create(create));
      expect(failure.message).not.toContain(config.token);
      let foreign = true;
      const calls: string[] = [];
      const { actions, expire } = yield* makeTestVms(
        config,
        store,
        async (url, init) => {
          calls.push(String(init?.method));
          if (String(url).includes("?name=")) return Response.json({ servers: [vm] });
          if (init?.method === "DELETE") return Response.json({ action: { id: 2 } });
          return Response.json({ server: foreign ? { ...vm, labels: {} } : vm });
        },
        Effect.succeed(key),
      );
      yield* Effect.flip(actions.create(create));
      yield* expire;
      expect(calls).toEqual([]);
      expect(yield* actions.status(owner)).toMatchObject({ id: 42 });
      yield* TestClock.adjust("5 minutes");
      yield* Effect.flip(expire);
      expect(calls).toEqual(["GET", "GET"]);
      foreign = false;
      yield* expire;
      expect(calls).toEqual(["GET", "GET", "GET", "DELETE"]);
    }),
);
