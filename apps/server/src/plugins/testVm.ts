import * as NodeNet from "node:net";
import {
  definePlugin,
  PluginContext,
  PluginError,
  type DeployProviderStorage,
} from "@t3tools/plugin-api";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const isPluginError = Schema.is(PluginError);
const fail = (message: string) => new PluginError({ message });
const id = Schema.Int.check(Schema.isGreaterThan(0));
const slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,31}$/));
const options = Schema.Struct({
  serverType: slug,
  image: Schema.String.check(Schema.isPattern(/^(ubuntu-\d{2}\.\d{2}|debian-\d{2})$/)),
  location: slug,
  ttlMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 120 })),
  maxCreatesPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
});
export const testVmConfig = Schema.Struct({
  ...options.fields,
  allowPaidCreation: Schema.Literal(true),
  token: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{64}$/)),
  sshKeyId: id,
  firewallId: id,
});
const lease = Schema.Struct({
  threadId: Schema.NonEmptyString,
  key: Schema.String.check(Schema.isUUID(4)),
  expiresAt: Schema.Int,
  serverId: Schema.NullOr(id),
});
const ledger = Schema.Struct({
  day: Schema.Int,
  count: Schema.Int,
  active: Schema.NullOr(lease),
});
type Lease = typeof lease.Type;
type Ledger = typeof ledger.Type;

const server = Schema.Struct({
  id,
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  status: Schema.String,
  public_net: Schema.Struct({
    ipv4: Schema.NullOr(Schema.Struct({ ip: Schema.String })),
  }),
});
const view = Schema.Struct({
  status: Schema.String,
  id: Schema.NullOr(id),
  ipv4: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
});
const confirm = Schema.Struct({ acceptCharges: Schema.Literal(true) });
const target = Schema.Struct({ id });
const owner = { threadId: Schema.NonEmptyString };
export const testVmActions = {
  options: { input: Schema.Struct({}), output: options },
  create: { input: Schema.Struct({ ...owner, ...confirm.fields }), output: view },
  status: { input: Schema.Struct(owner), output: view },
  destroy: { input: Schema.Struct({ ...owner, ...target.fields }), output: view },
};
export const testVmInputs = { create: confirm, destroy: target };

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function hetzner(token: string, send: typeof fetch) {
  return <A>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    response: Schema.Codec<A, unknown>,
    body?: object,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const result = await send("https://api.hetzner.cloud/v1/servers" + path, {
          method,
          redirect: "error",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
          ...(body ? { body: encodeBody(body) } : {}),
        });
        if (method === "GET" && path.startsWith("/") && result.status === 404)
          return { server: null };
        if (!result.ok)
          throw fail(
            "Hetzner returned HTTP " + result.status + ". Check the project and VM status.",
          );
        return (await result.json()) as unknown;
      },
      catch: (e) =>
        isPluginError(e) ? e : fail("Hetzner request failed. Check VM status before retrying."),
    }).pipe(
      Effect.flatMap((data) =>
        Schema.decodeUnknownEffect(response)(data).pipe(
          Effect.mapError(() =>
            fail("Unexpected Hetzner response. Check the project before retrying."),
          ),
        ),
      ),
    );
}

const name = (active: Lease) => "p0-test-" + active.key;
const summary = (active: Lease, vm: typeof server.Type) => {
  const ip = vm.public_net.ipv4?.ip;
  return {
    status: vm.status,
    id: vm.id,
    ipv4: ip && NodeNet.isIPv4(ip) ? ip : null,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.expiresAt)),
  };
};
const absent = { status: "absent", id: null, ipv4: null, expiresAt: null };

export const makeTestVms = Effect.fn("testVm.make")(function* (
  config: typeof testVmConfig.Type,
  storage: DeployProviderStorage,
  send: typeof fetch,
  nextKey: Effect.Effect<string, PluginError>,
) {
  const lock = yield* Semaphore.make(1);
  // Host invocations can outlive the plugin scope. Drain in-flight changes before a restart.
  let closed = false;
  yield* Effect.addFinalizer(() => {
    closed = true;
    return lock.withPermits(1)(Effect.void);
  });
  const request = hetzner(config.token, send);
  const save = (state: Ledger) =>
    storage.set("ledger", Schema.encodeSync(Schema.fromJsonString(ledger))(state));
  const read = Effect.gen(function* () {
    if (closed) return yield* fail("The VM plugin has stopped.");
    const data = yield* storage.get("ledger");
    if (Option.isNone(data)) return { day: -1, count: 0, active: null };
    return yield* Schema.decodeEffect(Schema.fromJsonString(ledger))(data.value).pipe(
      Effect.mapError(() => fail("Invalid VM ledger. Check the Hetzner project manually.")),
    );
  });

  const create = Effect.fn("testVm.create")(function* ({
    threadId,
    acceptCharges,
  }: typeof testVmActions.create.input.Type) {
    if (acceptCharges !== true) return yield* fail("Confirm paid creation first.");
    const state = yield* read;
    if (state.active)
      return yield* fail("The VM slot is reserved. Check status before creating another VM.");
    const now = yield* Clock.currentTimeMillis;
    const day = Math.floor(now / 86_400_000);
    const count = day === state.day ? state.count : 0;
    if (count >= config.maxCreatesPerDay) return yield* fail("Daily VM creation limit reached.");
    const active: Lease = {
      key: yield* nextKey,
      threadId,
      serverId: null,
      expiresAt: now + config.ttlMinutes * 60_000,
    };
    // Reserve before the paid request. A timeout may still have created the server.
    const reserved = { active, day, count: count + 1 };
    yield* save(reserved);
    const { server: vm } = yield* request("POST", "", Schema.Struct({ server }), {
      name: name(active),
      labels: { "p0-test-vm": active.key },
      server_type: config.serverType,
      image: config.image,
      location: config.location,
      ssh_keys: [config.sshKeyId],
      firewalls: [{ firewall: config.firewallId }],
      start_after_create: true,
      public_net: { enable_ipv4: true, enable_ipv6: false },
    });
    if (vm.name !== name(active) || vm.labels["p0-test-vm"] !== active.key)
      return yield* fail("Unexpected VM identity. Check the Hetzner project manually.");
    yield* save({ ...reserved, active: { ...active, serverId: vm.id } });
    return summary(active, vm);
  }, lock.withPermits(1));

  const reconcile = Effect.fn("testVm.reconcile")(function* (
    action: { threadId: string; id?: number } | "expire",
  ) {
    const state = yield* read;
    const { active } = state;
    if (!active) return absent;
    const expired = (yield* Clock.currentTimeMillis) >= active.expiresAt;
    if (action === "expire") {
      if (!expired) return absent;
    } else if (action.threadId !== active.threadId) {
      return yield* fail("This VM is reserved by another thread.");
    }
    const vm =
      active.serverId === null
        ? (yield* request(
            "GET",
            "?name=" + name(active),
            Schema.Struct({
              servers: Schema.Array(server).check(Schema.isMaxLength(1)),
            }),
          )).servers[0]
        : (yield* request(
            "GET",
            "/" + active.serverId,
            Schema.Struct({ server: Schema.NullOr(server) }),
          )).server;
    if (!vm) {
      if (!active.serverId && !expired)
        return {
          ...absent,
          status: "pending",
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.expiresAt)),
        };
      yield* save({ ...state, active: null });
      return absent;
    }
    if (
      vm.name !== name(active) ||
      vm.labels["p0-test-vm"] !== active.key ||
      (active.serverId !== null && vm.id !== active.serverId)
    )
      return yield* fail("VM identity changed. Refusing to manage it. Check Hetzner manually.");
    if (active.serverId === null) yield* save({ ...state, active: { ...active, serverId: vm.id } });
    if (action !== "expire" && action.id === undefined) return summary(active, vm);
    if (action !== "expire" && action.id !== vm.id)
      return yield* fail("That ID does not match this thread's VM.");
    if (vm.status !== "deleting")
      yield* request("DELETE", "/" + vm.id, Schema.Struct({ action: Schema.Unknown }));
    return { ...summary(active, vm), status: "deleting", ipv4: null };
  }, lock.withPermits(1));

  const { serverType, image, location, ttlMinutes, maxCreatesPerDay } = config;
  return {
    actions: {
      options: () => Effect.succeed({ serverType, image, location, ttlMinutes, maxCreatesPerDay }),
      create,
      status: (input: typeof testVmActions.status.input.Type) =>
        reconcile({ threadId: input.threadId }),
      destroy: (input: typeof testVmActions.destroy.input.Type) => reconcile(input),
    },
    expire: reconcile("expire"),
  };
});

export const readTestVmConfig = Effect.fn("testVm.readConfig")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* fs.readFileString(path.join(dataDir, "config.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(testVmConfig))),
    Effect.mapError(() => fail("Check plugins/test-vms/config.json and the paid creation opt-in.")),
  );
});

export const testVmPlugin = definePlugin({
  manifest: {
    id: "test-vms",
    name: "Disposable test VMs",
    description:
      "Allow local Full access agents to create and permanently delete paid Hetzner Cloud test servers with operator-defined limits.",
    version: "1.0.0",
    unofficial: true,
    capabilities: ["network:outbound", "agent:instructions"],
    externalServices: ["Hetzner Cloud"],
    httpRoutes: [],
  },
  actions: testVmActions,
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    const config = yield* readTestVmConfig(context.dataDir);
    const random = yield* SecureRandom.SecureRandom;
    const { actions, expire } = yield* makeTestVms(
      config,
      context.storage,
      fetch,
      random.uuidV4().pipe(Effect.mapError(() => fail("Could not reserve a VM identity."))),
    );
    let failed = false;
    yield* expire.pipe(
      Effect.matchEffect({
        onFailure: () => {
          if (failed) return Effect.void;
          failed = true;
          return context.reportStatus(
            "VM cleanup failed. Check the Hetzner project for billable servers.",
          );
        },
        onSuccess: () => {
          if (!failed) return Effect.void;
          failed = false;
          return context.reportStatus(null);
        },
      }),
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.forever,
      Effect.forkScoped,
    );
    return {
      actions,
      agentInstructions: Effect.succeed(
        "For disposable cloud test VMs use p0_code and p0.testVm.options(). Only create after explicit user approval of charges. Check status after timeouts, verify the SSH host key, destroy after testing and confirm absent.",
      ),
    };
  }),
});
