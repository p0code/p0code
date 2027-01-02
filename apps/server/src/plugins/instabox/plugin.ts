import {
  definePlugin,
  PluginContext,
  type DeployProviderStorage,
  type PluginError,
} from "@t3tools/plugin-api";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { hosted } from "./hosted.ts";
import {
  actions,
  configSchema,
  fail,
  ledger,
  remoteName,
  type Config,
  type Lease,
} from "./model.ts";
import { openSsh, ssh, type Ssh } from "./ssh.ts";

const absent = { id: null, status: "absent", provider: null, expiresAt: null };
const view = (box: Lease, status: string) => ({
  id: box.key,
  status,
  provider: box.provider,
  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(box.expiresAt)),
});
type Input<K extends keyof typeof actions> = (typeof actions)[K]["input"]["Type"];

export const makeBoxes = Effect.fn("instabox.make")(function* (
  config: Config,
  storage: DeployProviderStorage,
  send: typeof fetch,
  run: Ssh,
  nextKey: Effect.Effect<string, PluginError>,
) {
  const lock = yield* Semaphore.make(1);
  let closed = false;
  yield* Effect.addFinalizer(() => {
    closed = true;
    return lock.withPermits(1)(Effect.void);
  });
  const backends = {
    ssh: config.ssh && ssh(config.ssh, run),
    hosted: config.hosted && hosted(config.hosted.apiKey, send),
  };
  const backend = (provider: Lease["provider"]) => {
    const selected = backends[provider];
    return selected
      ? Effect.succeed(selected)
      : Effect.fail(
          fail("Configure the " + provider + " backend in plugins/instabox/config.json first."),
        );
  };
  const settings = Effect.gen(function* () {
    const saved = yield* storage.get("hostedDefault");
    return {
      canSwitch: Boolean(config.ssh && config.hosted),
      hostedDefault: !!config.hosted && (!config.ssh || Option.getOrUndefined(saved) === "true"),
    };
  });
  const setDefault = Effect.fn("instabox.setDefault")(function* ({ value }: Input<"settings.set">) {
    yield* backend(value ? "hosted" : "ssh");
    yield* storage.set("hostedDefault", String(value));
    return yield* settings;
  });
  const options = Effect.gen(function* () {
    const { hostedDefault } = yield* settings;
    return {
      defaultProvider: hostedDefault ? ("hosted" as const) : ("ssh" as const),
      hostedConfigured: !!config.hosted,
      sshImage: config.ssh?.image ?? null,
      ttlMinutes: config.ttlMinutes,
      maxCreatesPerDay: config.maxCreatesPerDay,
    };
  });
  const save = (state: typeof ledger.Type) =>
    storage.set("ledger", Schema.encodeSync(Schema.fromJsonString(ledger))(state));
  const read = Effect.gen(function* () {
    if (closed) return yield* fail("InstaBox has stopped.");
    const saved = yield* storage.get("ledger");
    if (Option.isNone(saved)) return { day: -1, count: 0, active: null };
    return yield* Schema.decodeEffect(Schema.fromJsonString(ledger))(saved.value).pipe(
      Effect.mapError(() =>
        fail("Invalid InstaBox ledger. Check the configured servers before resetting it."),
      ),
    );
  });
  const create = Effect.fn("instabox.create")(function* (input: Input<"create">) {
    const provider = input.provider ?? (yield* options).defaultProvider;
    const api = yield* backend(provider);
    if (provider === "hosted" && !input.acceptCharges)
      return yield* fail("Confirm user approval of InstaBox charges first.");
    const state = yield* read;
    if (state.active)
      return yield* fail("A box is already reserved. Check status before creating another.");
    const now = yield* Clock.currentTimeMillis;
    const day = Math.floor(now / 86400000);
    const count = day === state.day ? state.count : 0;
    if (count >= config.maxCreatesPerDay) return yield* fail("Daily box creation limit reached.");
    const box: Lease = {
      key: yield* nextKey,
      provider,
      threadId: input.threadId,
      expiresAt: now + 60000 * config.ttlMinutes,
      remoteId: null,
    };
    // A lost response can still mean a billable box. Recover it by its unique name.
    const reserved = { day, count: count + 1, active: box };
    yield* save(reserved);
    const remoteId = yield* api.create(box, config.ttlMinutes * 60);
    yield* save({ ...reserved, active: { ...box, remoteId } });
    return view(box, provider === "hosted" ? "creating" : "running");
  }, lock.withPermits(1));

  const inspect = Effect.fn("instabox.inspect")(function* (
    input: { threadId: string; id?: string } | "expire",
  ) {
    const state = yield* read;
    const box = state.active;
    if (!box) return null;
    const expired = (yield* Clock.currentTimeMillis) >= box.expiresAt;
    if (input === "expire") {
      if (!expired) return null;
    } else if (
      box.threadId !== input.threadId ||
      (input.id !== undefined && input.id !== box.key)
    ) {
      return yield* fail("This box does not belong to the current thread or its ID changed.");
    }
    const api = yield* backend(box.provider);
    const machine = yield* api.inspect(box);
    const clear = save({ ...state, active: null });
    if (!machine) {
      if (!box.remoteId && !expired)
        return { box, status: "pending", id: null, clear, api, expired };
      yield* clear;
      return null;
    }
    if (machine.name !== remoteName(box) || (box.remoteId && machine.id !== box.remoteId))
      return yield* fail("Box identity changed. Check the provider manually.");
    if (machine.state === "deleted") {
      yield* clear;
      return null;
    }
    if (!box.remoteId) yield* save({ ...state, active: { ...box, remoteId: machine.id } });
    return { box, status: machine.state, id: machine.id, clear, api, expired };
  });
  const reconcile = Effect.fn("instabox.reconcile")(function* (
    input: Input<"status"> | Input<"destroy"> | "expire",
  ) {
    const current = yield* inspect(input);
    if (!current) return absent;
    const { box, status, id, clear, api, expired } = current;
    if (!id || status === "deleting" || (!expired && input !== "expire" && !("id" in input)))
      return view(box, status);
    const outcome = yield* api.destroy(id);
    if (outcome === "absent") {
      yield* clear;
      return absent;
    }
    return view(box, outcome);
  }, lock.withPermits(1));
  const exec = Effect.fn("instabox.exec")(function* (input: Input<"exec">) {
    const current = yield* inspect(input);
    if (
      !current?.id ||
      current.status !== "running" ||
      (yield* Clock.currentTimeMillis) >= current.box.expiresAt
    )
      return yield* fail("No running box. Check status before executing.");
    return yield* current.api.exec(current.id, input.command);
  }, lock.withPermits(1));
  return {
    methods: {
      "settings.get": () => settings,
      "settings.set": setDefault,
      options: () => options,
      create,
      status: (input: Input<"status">) => reconcile(input),
      exec,
      destroy: (input: Input<"destroy">) => reconcile(input),
    },
    expire: reconcile("expire"),
  };
});

export const readInstaBoxConfig = Effect.fn("instabox.readConfig")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(dataDir, "config.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(configSchema))),
    Effect.mapError(() =>
      fail(
        "Check plugins/instabox/config.json. Configure SSH, hosted InstaBox with paid creation approved, or both.",
      ),
    ),
  );
});

export const instaboxPlugin = definePlugin({
  manifest: {
    id: "instabox",
    name: "InstaBox",
    version: "1.0.0",
    unofficial: true,
    description:
      "Let local Full access agents run shell jobs in a temporary Docker container over SSH or a paid InstaBox sandbox.",
    capabilities: ["network:outbound", "process:spawn", "agent:instructions"],
    externalServices: ["InstaBox", "Your SSH server"],
    httpRoutes: [],
    settings: [
      {
        key: "hostedDefault",
        type: "boolean",
        label: "Use hosted InstaBox by default",
        description:
          "Off uses your SSH server. Configure both to switch. Hosted jobs can incur charges. Existing boxes stay on their original server.",
      },
    ],
  },
  actions,
  start: Effect.gen(function* () {
    const context = yield* PluginContext;
    const config = yield* readInstaBoxConfig(context.dataDir);
    const random = yield* SecureRandom.SecureRandom;
    const { methods, expire } = yield* makeBoxes(
      config,
      context.storage,
      fetch,
      openSsh(yield* ChildProcessSpawner.ChildProcessSpawner),
      random.uuidV4().pipe(Effect.mapError(() => fail("Could not reserve a box identity."))),
    );
    let failed = false;
    yield* expire.pipe(
      Effect.matchEffect({
        onFailure: () => {
          if (failed) return Effect.void;
          failed = true;
          return context.reportStatus(
            "Box cleanup failed. Check your provider for running boxes and charges.",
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
      actions: methods,
      agentInstructions: Effect.succeed(
        "For temporary remote jobs use p0_code with p0.help('instabox') and p0.instabox.options(). Only use hosted with explicit user approval of charges. Check status after errors. Save results, destroy and confirm absent.",
      ),
    };
  }),
});
