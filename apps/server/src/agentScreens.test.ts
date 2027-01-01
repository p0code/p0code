// @effect-diagnostics nodeBuiltinImport:off -- In-memory duplex streams stand in for the daemon.
import * as NodeStream from "node:stream";
import { expect, it } from "@effect/vitest";
import { AgentDesktopInput, AgentScreenInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import {
  AgentScreens,
  DesktopControl,
  makeDesktopViewer,
  makeHostScreens,
  readAgentScreen,
} from "./agentScreens.ts";

const validDesktopInput = Schema.is(AgentDesktopInput);
const validInput = Schema.is(AgentScreenInput);

it.effect("reads only the local adapter's list and numbered JPEGs", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const send: typeof fetch = async (url, init) => {
      requests.push(String(url));
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toEqual({ "X-Desktop": "1" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return requests.length === 1
        ? Response.json({ "2": " Work ", bad: "skip" })
        : new Response(Uint8Array.of(255, 216, 255, 217), {
            headers: { "Content-Type": "image/jpeg" },
          });
    };
    expect(yield* readAgentScreen({}, send)).toEqual({
      status: "ready",
      screens: [{ id: "2", label: "Work" }],
    });
    expect(yield* readAgentScreen({ screenId: "2" }, send)).toEqual({
      status: "frame",
      jpeg: "/9j/2Q==",
    });
    expect(validInput({ screenId: "../other" })).toBe(false);
    expect(yield* readAgentScreen({ screenId: "../other" }, send)).toEqual({ status: "missing" });
    expect(requests).toEqual(["http://127.0.0.1:45911/screens", "http://127.0.0.1:45911/frame/2"]);
  }),
);

it.effect("distinguishes a closed desktop from an unavailable or invalid adapter", () =>
  Effect.gen(function* () {
    const frame = { screenId: "1" };
    expect(yield* readAgentScreen(frame, async () => new Response(null, { status: 404 }))).toEqual({
      status: "missing",
    });
    for (const response of [
      new Response(null, { status: 503 }),
      new Response("bad", { headers: { "content-type": "image/jpeg" } }),
      new Response("text"),
    ]) {
      expect(yield* readAgentScreen(frame, async () => response)).toEqual({
        status: "unavailable",
      });
    }
    for (const response of [
      Response.json({ "1": false }),
      Response.json({ bad: "unknown id" }),
      Response.json({ "1": "a".repeat(66000) }),
    ]) {
      expect(yield* readAgentScreen({}, async () => response)).toEqual({ status: "unavailable" });
    }
  }),
);

const empty = { status: "ready", screens: [] } as const;
const visible = { status: "ready", screens: [{ id: "1", label: "p0code" }] } as const;
const launch = { launchIfEmpty: true };

function viewer(
  read: (typeof AgentScreens.Service)["read"],
  connect: () => NodeStream.Duplex,
  platform: NodeJS.Platform = "linux",
) {
  return makeDesktopViewer.pipe(
    Effect.provideService(AgentScreens, { read }),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(DesktopControl, connect),
  );
}

function daemon(onCreate: (socket: NodeStream.Duplex, request: string) => void) {
  return new NodeStream.Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      onCreate(this, chunk.toString("utf8"));
      done();
    },
  });
}

it.effect("shares one desktop across viewers and only retires the matching live lease", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const sockets: NodeStream.Duplex[] = [];
    const requests: string[] = [];
    let listed = false;
    const read = () => Effect.succeed(listed ? visible : empty);
    const view = yield* Scope.provide(
      viewer(read, () => {
        const socket = daemon((connection, request) => {
          requests.push(request);
          if (requests.length > 1) listed = true;
          connection.push('{"n":');
          connection.push("1}\n");
        });
        sockets.push(socket);
        return socket;
      }),
      scope,
    );

    expect(yield* view({})).toEqual(empty);
    expect(sockets).toHaveLength(0);
    expect(yield* Effect.all([view(launch), view(launch)], { concurrency: "unbounded" })).toEqual([
      empty,
      empty,
    ]);
    expect(requests).toEqual(['{"op":"create","label":"p0code"}\n']);
    listed = true;
    const first = yield* view({});
    if (first.status !== "ready" || !first.leaseId) throw new Error("Missing desktop lease");
    expect(first).toEqual({ ...visible, ownedScreenId: "1", leaseId: first.leaseId });
    const stop = { stopId: "1", leaseId: first.leaseId };
    expect(validDesktopInput(stop)).toBe(true);
    expect(yield* view({ stopId: "2", leaseId: first.leaseId })).toEqual(first);
    expect(yield* view({ stopId: "1" })).toEqual(first);
    expect(yield* view(launch)).toEqual(first);
    expect(sockets[0]?.destroyed).toBe(false);
    expect(yield* read()).toEqual(visible);

    listed = false;
    expect(yield* view({ ...stop, launchIfEmpty: true })).toEqual(empty);
    expect(sockets[0]?.destroyed).toBe(true);
    expect(sockets).toHaveLength(1);
    const second = yield* view(launch);
    if (second.status !== "ready" || !second.leaseId) throw new Error("Missing replacement lease");
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(yield* view(stop)).toEqual(second);
    expect(sockets[1]?.destroyed).toBe(false);
    sockets[1]?.destroy(new Error("disconnected"));
    expect(yield* view({})).toEqual(visible);
    listed = false;
    yield* view(launch);
    expect(sockets[2]?.destroyed).toBe(false);
    yield* Scope.close(scope, Exit.void);
    expect(sockets[2]?.destroyed).toBe(true);
  }),
);

it.effect(
  "launch requires two successful empty lists on Linux and never follows a frame request",
  () =>
    Effect.gen(function* () {
      const unavailable = { status: "unavailable" } as const;
      let attempts = 0;
      const connect = () => {
        attempts++;
        throw new Error("offline");
      };
      const results = [unavailable, empty, unavailable, empty, visible];
      const view = yield* viewer(
        ({ screenId }) =>
          Effect.succeed(screenId ? { status: "missing" } : (results.shift() ?? empty)),
        connect,
      );
      expect(yield* view({ ...launch, screenId: "1" })).toEqual({ status: "missing" });
      expect(yield* view(launch)).toEqual(unavailable);
      expect(yield* view(launch)).toEqual(unavailable);
      expect(yield* view(launch)).toEqual(visible);
      const unsupported = yield* viewer(() => Effect.succeed(empty), connect, "darwin");
      expect(yield* unsupported(launch)).toEqual({ status: "launchFailed" });
      expect(attempts).toBe(0);
      expect(yield* view(launch)).toEqual({ status: "launchFailed" });
      expect(attempts).toBe(1);
    }),
);

it.effect("closes a failed, timed out or interrupted launch and allows retry", () =>
  Effect.gen(function* () {
    const sockets: NodeStream.Duplex[] = [];
    const replies = ['{"error":"busy"}\n', '{"n":0}\n', '{"n":"1"}\n', " ".repeat(4097), null];
    const view = yield* viewer(
      () => Effect.succeed(empty),
      () => {
        const socket = daemon((connection) => {
          const reply = replies.shift();
          if (reply !== undefined) connection.push(reply);
        });
        sockets.push(socket);
        return socket;
      },
    );
    const count = replies.length;
    for (let i = 0; i < count; i++) {
      expect(yield* view(launch)).toEqual({ status: "launchFailed" });
      expect(sockets[i]?.destroyed).toBe(true);
    }
    const pending = yield* Effect.forkChild(view(launch), { startImmediately: true });
    yield* TestClock.adjust("11 seconds");
    expect(yield* Fiber.join(pending)).toEqual({ status: "launchFailed" });
    expect(sockets.at(-1)?.destroyed).toBe(true);
    const cancelled = yield* Effect.forkChild(view(launch), { startImmediately: true });
    expect(sockets.at(-1)?.destroyed).toBe(false);
    yield* Fiber.interrupt(cancelled);
    expect(sockets.at(-1)?.destroyed).toBe(true);
  }),
);

it.effect(
  "starts one private desktop on explicit launch without an adapter and expires its controls",
  () =>
    Effect.gen(function* () {
      let starts = 0;
      let stops = 0;
      let refused = false;
      const host = makeHostScreens(
        async () => {
          if (!refused) return new Response(null, { status: 503 });
          throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        },
        async () => {
          starts++;
          let alive = true;
          return {
            env: { DISPLAY: ":151", XAUTHORITY: "/test/auth" },
            controlId: String(starts).repeat(64),
            alive: () => alive,
            frame: async () => "jpeg",
            stop: () => {
              alive = false;
              stops++;
            },
          };
        },
      );
      const scope = yield* Scope.make();
      const view = yield* Scope.provide(
        makeDesktopViewer.pipe(Effect.provideService(AgentScreens, host)),
        scope,
      );
      expect(yield* view(launch)).toEqual({ status: "unavailable" });
      refused = true;
      expect(yield* view({})).toEqual(empty);
      expect(yield* view({ ...launch, screenId: "0" })).toEqual({ status: "unavailable" });
      expect(starts).toBe(0);
      const [first, second] = yield* Effect.all([view(launch), view(launch)], {
        concurrency: "unbounded",
      });
      expect(first).toEqual(second);
      if (first.status !== "ready" || !first.leaseId) throw new Error("Missing lease");
      expect(first.ownedScreenId).toBe("0");
      expect(starts).toBe(1);
      expect(yield* host.read({ screenId: "0" })).toEqual({ status: "frame", jpeg: "jpeg" });
      expect(yield* view({ screenId: "0" })).toMatchObject({ controlId: "1".repeat(64) });
      expect(yield* view({ stopId: "0", leaseId: first.leaseId })).toEqual(empty);
      yield* view(launch);
      yield* view({ stopId: "0", leaseId: first.leaseId });
      expect(stops).toBe(1);
      expect(yield* view({ screenId: "0" })).toMatchObject({ controlId: "2".repeat(64) });
      yield* Scope.close(scope, Exit.void);
      expect(stops).toBe(2);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);
