import { expect, it } from "@effect/vitest";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { actions, configSchema } from "./model.ts";
import { makeBoxes } from "./plugin.ts";
import type { Ssh } from "./ssh.ts";

const key = "79ca4516-d8d1-4025-9448-cad79e40432a";
const owner = { threadId: "owner" };
const target = { ...owner, id: key };
const config = Schema.decodeSync(configSchema)({
  ssh: { host: "job-server", image: "node:24-alpine" },
  hosted: { apiKey: "ibk_fixture", allowPaidCreation: true },
  ttlMinutes: 5,
  maxCreatesPerDay: 1,
});
const machineId = "m_" + "a".repeat(26);
const name = "p0-" + key;
const containerId = "b".repeat(64);

function fixture() {
  const store = new Map<string, string>();
  const storage: DeployProviderStorage = {
    get: (k) => Effect.sync(() => Option.fromUndefinedOr(store.get(k))),
    set: (k, v) =>
      Effect.sync(() => {
        store.set(k, v);
      }),
    remove: (k) =>
      Effect.sync(() => {
        store.delete(k);
      }),
  };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const responses: Response[] = [];
  const send: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const response = responses.shift();
    if (!response) throw new Error("ibk_fixture");
    return response;
  };
  const commands: Array<{ args: ReadonlyArray<string>; stdin: string | undefined }> = [];
  const run: Ssh = (args, stdin) =>
    Effect.sync(() => {
      commands.push({ args, stdin });
      const cmd = args.at(-1) ?? "";
      const stdout = cmd.startsWith("docker run")
        ? containerId
        : cmd.startsWith("docker ps")
          ? containerId + " " + name + " running"
          : "42";
      return { stdout, stderr: "", exitCode: 0, truncated: false };
    });
  return {
    commands,
    calls,
    responses,
    store,
    start: makeBoxes(config, storage, send, run, Effect.succeed(key)),
  };
}

const isConfig = Schema.is(configSchema);
const isExec = Schema.is(actions.exec.input);

it("rejects incomplete setup, untrusted SSH arguments and invalid scripts", () => {
  for (const patch of [
    { ssh: undefined, hosted: undefined },
    { ssh: { host: "-Fconfig", image: "node:24-alpine" } },
    { ssh: { host: "server", image: "arbitrary:latest" } },
    { ttlMinutes: 0 },
    { maxCreatesPerDay: 25 },
    { hosted: { apiKey: "ibk_fixture", allowPaidCreation: false } },
  ])
    expect(isConfig({ ...config, ...patch })).toBe(false);
  for (const command of ["", " ", "x\0y", "x".repeat(8001)])
    expect(isExec({ ...target, command })).toBe(false);
});

it.effect(
  "defaults to SSH, sends scripts only on stdin and locks the box to its thread and backend",
  () =>
    Effect.gen(function* () {
      const { start, calls, commands } = fixture();
      const { methods: m } = yield* start;
      expect(yield* m.options()).toEqual({
        defaultProvider: "ssh",
        sshImage: "node:24-alpine",
        hostedConfigured: true,
        ttlMinutes: 5,
        maxCreatesPerDay: 1,
      });
      expect(yield* m.create(owner)).toMatchObject({ status: "running", id: key });
      yield* m["settings.set"]({ key: "hostedDefault", value: true });
      const command = "echo 'hello'; printf '%s' \"$HOME\"";
      yield* Effect.flip(m.exec({ ...target, threadId: "other", command }));
      yield* Effect.flip(m.destroy({ ...target, threadId: "other" }));
      yield* Effect.flip(m.status({ threadId: "other" }));
      yield* Effect.flip(m.destroy({ ...target, id: "wrong" }));
      expect(commands).toHaveLength(1);
      expect(commands[0]?.args).toContain("-oStrictHostKeyChecking=yes");
      expect(commands[0]?.args.at(-1)).toContain("--network=none");
      expect(commands[0]?.args.at(-1)).toMatch(/node:24-alpine 300$/);
      expect(yield* m.exec({ ...target, command })).toMatchObject({ stdout: "42" });
      expect(commands.at(-1)?.stdin).toBe(command + "\n");
      expect(commands.at(-1)?.args.join(" ")).not.toContain(command);
      expect(commands.at(-1)?.args.at(-1)).toContain("docker exec -i " + containerId);
      expect(yield* m.destroy(target)).toMatchObject({ status: "absent" });
      expect(commands.at(-1)?.args.at(-1)).toBe("docker rm -f " + containerId);
      expect(calls).toHaveLength(0);
      expect((yield* Effect.flip(m.create({ ...owner, provider: "ssh" }))).message).toContain(
        "Daily",
      );
    }),
);

it.effect(
  "requires hosted confirmation and uses the server-side lifetime and exact delete confirmation",
  () =>
    Effect.gen(function* () {
      const { start, calls, responses, store, commands } = fixture();
      const { methods: m } = yield* start;
      yield* m["settings.set"]({ key: "hostedDefault", value: true });
      expect((yield* (yield* start).methods.options()).defaultProvider).toBe("hosted");
      yield* Effect.flip(m.create(owner));
      expect(calls).toHaveLength(0);
      const machine = { id: machineId, name, state: "running" };
      responses.push(
        Response.json({ machineId }, { status: 202 }),
        Response.json(machine),
        Response.json({
          exitCode: 1,
          stdout: "x".repeat(50000),
          stderr: "exit",
          timedOut: false,
          truncated: false,
        }),
        Response.json(machine),
        Response.json({ machineId }, { status: 202 }),
        new Response(null, { status: 404 }),
      );
      expect(yield* m.create({ ...owner, acceptCharges: true })).toMatchObject({
        status: "creating",
      });
      expect(calls[0]?.init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: { "Idempotency-Key": key, "X-API-Key": "ibk_fixture" },
      });
      expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
        name,
        deleteAfterSeconds: 300,
      });
      expect(store.get("ledger")).not.toContain("ibk_");
      const output = yield* m.exec({ ...target, command: "exit 1" });
      expect(output).toMatchObject({ truncated: true, exitCode: 1, stderr: "exit" });
      expect(output.stdout.length).toBeLessThanOrEqual(10000);
      expect(calls[2]?.url).toBe("https://api.instabox.sh/v1/machines/" + machineId + "/exec");
      expect(yield* m.destroy(target)).toMatchObject({ status: "deleting" });
      expect(calls[4]?.init).toMatchObject({
        method: "DELETE",
        headers: { "X-Confirm-Delete": machineId },
      });
      expect(yield* m.status(owner)).toMatchObject({ status: "absent" });
      expect(commands).toHaveLength(0);
    }),
);

it.effect("reserves before an ambiguous create, recovers by name, and refuses a replacement", () =>
  Effect.gen(function* () {
    const { start, calls, responses } = fixture();
    const { methods: m } = yield* start;
    const error = yield* Effect.flip(
      m.create({ ...owner, provider: "hosted", acceptCharges: true }),
    );
    expect(error.message).not.toContain("ibk_fixture");
    const { methods: again } = yield* start;
    yield* Effect.flip(again.create(owner));
    expect(calls).toHaveLength(1);
    responses.push(
      new Response(null, { status: 404 }),
      Response.json({ id: machineId, name, state: "running" }),
      Response.json({ id: machineId, name: "other", state: "running" }),
    );
    expect(yield* again.status(owner)).toMatchObject({ status: "pending" });
    expect(calls[1]?.url).toMatch(new RegExp("/" + name + "$"));
    expect(yield* again.status(owner)).toMatchObject({ status: "running", id: key });
    yield* Effect.flip(again.destroy(target));
    expect(calls.at(-1)?.init.method).toBe("GET");
  }),
);

it.effect("serializes concurrent requests and cleans up expired boxes after a restart", () =>
  Effect.gen(function* () {
    const { start, commands } = fixture();
    const { methods: m } = yield* start;
    const attempts = yield* Effect.forEach([m.create(owner), m.create(owner)], Effect.result, {
      concurrency: "unbounded",
    });
    expect(attempts.map((a) => a._tag).sort()).toEqual(["Failure", "Success"]);
    expect(commands).toHaveLength(1);
    yield* TestClock.adjust("5 minutes");
    const restarted = yield* start;
    yield* Effect.flip(restarted.methods.exec({ ...target, command: "echo late" }));
    yield* restarted.expire;
    expect(commands.at(-1)?.args.at(-1)).toBe("docker rm -f " + containerId);
    expect(yield* restarted.methods.status(owner)).toMatchObject({ status: "absent" });
  }),
);
