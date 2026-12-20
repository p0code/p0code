import {
  type ScreenShareDelivery,
  ScreenShareRelayError,
  type ScreenShareRole,
  type ScreenShareSendInput,
  ScreenShareSessionId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ScreenShareRelay from "./ScreenShareRelay.ts";

const sessionId = Schema.decodeSync(ScreenShareSessionId)("abcdefghijklmnopqrstuv");

/** Subscribes in the background and returns the deliveries it receives, after the relay's ready. */
const listen = (
  relay: ScreenShareRelay.ScreenShareRelay["Service"],
  role: ScreenShareRole,
  authSession: string,
) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<ScreenShareDelivery>();
    const fiber = yield* relay.subscribe({ sessionId, role }, authSession).pipe(
      Stream.runForEach((delivery) => Queue.offer(received, delivery)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const ready = yield* Queue.take(received);
    assert.deepStrictEqual(ready.signal, { type: "ready" });
    return { received, fiber };
  });

const failureReason = <A>(effect: Effect.Effect<A, ScreenShareRelayError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

it.effect("relays one viewer's signals to the host and back, stamped by the relay", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const host = yield* listen(relay, "host", "host-auth");
    const viewer = yield* listen(relay, "viewer", "viewer-auth");

    yield* relay.send(
      { sessionId, to: "host", signal: { type: "join", viewerName: "Sam" } },
      "viewer-auth",
    );
    const join = yield* Queue.take(host.received);
    assert.deepStrictEqual(join.signal, { type: "join", viewerName: "Sam" });
    assert.match(join.fromSession, /^client-\d+$/);
    assert.notInclude(join.fromSession, "viewer-auth");

    yield* relay.send(
      { sessionId, to: "viewer", signal: { type: "offer", sdp: "v=0" } },
      "host-auth",
    );
    const offer = yield* Queue.take(viewer.received);
    assert.deepStrictEqual(offer.signal, { type: "offer", sdp: "v=0" });
  }).pipe(Effect.scoped),
);

it.effect("refuses viewers without a host, second hosts, second viewers and the host itself", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const orphan = yield* failureReason(
      relay.subscribe({ sessionId, role: "viewer" }, "viewer-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(orphan, "not-found");

    yield* listen(relay, "host", "host-auth");
    const secondHost = yield* failureReason(
      relay.subscribe({ sessionId, role: "host" }, "other-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(secondHost, "taken");
    const selfView = yield* failureReason(
      relay.subscribe({ sessionId, role: "viewer" }, "host-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(selfView, "taken");

    yield* listen(relay, "viewer", "viewer-auth");
    const secondViewer = yield* failureReason(
      relay.subscribe({ sessionId, role: "viewer" }, "third-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(secondViewer, "taken");
  }).pipe(Effect.scoped),
);

it.effect("refuses signals from clients that are not the session's subscribers", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    yield* listen(relay, "host", "host-auth");
    yield* listen(relay, "viewer", "viewer-auth");
    const stranger = yield* failureReason(
      relay.send(
        { sessionId, to: "host", signal: { type: "end", reason: "viewer-left" } },
        "stranger",
      ),
    );
    assert.strictEqual(stranger, "not-found");
    // The host cannot speak as the viewer either.
    const spoof = yield* failureReason(
      relay.send(
        { sessionId, to: "host", signal: { type: "end", reason: "viewer-left" } },
        "host-auth",
      ),
    );
    assert.strictEqual(spoof, "not-found");
  }).pipe(Effect.scoped),
);

it.effect("tells the host when the viewer drops, and ends the viewer when the host stops", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const host = yield* listen(relay, "host", "host-auth");
    const viewer = yield* listen(relay, "viewer", "viewer-auth");
    yield* Fiber.interrupt(viewer.fiber);
    const dropped = yield* Queue.take(host.received);
    assert.deepStrictEqual(dropped, {
      fromSession: "relay",
      signal: { type: "end", reason: "viewer-disconnected" },
    });

    const again = yield* listen(relay, "viewer", "viewer-auth");
    yield* Fiber.interrupt(host.fiber);
    const ended = yield* Queue.take(again.received);
    assert.strictEqual(ended.signal.type, "end");
    yield* Fiber.join(again.fiber);
    // The session is gone with its host.
    const gone = yield* failureReason(
      relay.subscribe({ sessionId, role: "viewer" }, "viewer-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(gone, "not-found");
  }).pipe(Effect.scoped),
);

it.effect("ends active sessions when sharing is disabled and refuses later peers", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const host = yield* listen(relay, "host", "host-auth");
    const viewer = yield* listen(relay, "viewer", "viewer-auth");
    yield* relay.stopAll();

    assert.deepStrictEqual(yield* Queue.take(host.received), {
      fromSession: "relay",
      signal: { type: "end", reason: "sharing-disabled" },
    });
    assert.deepStrictEqual(yield* Queue.take(viewer.received), {
      fromSession: "relay",
      signal: { type: "end", reason: "sharing-disabled" },
    });
    yield* Fiber.join(host.fiber);
    yield* Fiber.join(viewer.fiber);

    const gone = yield* failureReason(
      relay.send(
        { sessionId, to: "viewer", signal: { type: "end", reason: "host-declined" } },
        "host-auth",
      ),
    );
    assert.strictEqual(gone, "not-found");
    const orphan = yield* failureReason(
      relay.subscribe({ sessionId, role: "viewer" }, "viewer-auth").pipe(Stream.runDrain),
    );
    assert.strictEqual(orphan, "not-found");
  }).pipe(Effect.scoped),
);

it.effect("limits how many signals one session may carry", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    yield* listen(relay, "host", "host-auth");
    yield* listen(relay, "viewer", "viewer-auth");
    const send = relay.send(
      { sessionId, to: "host", signal: { type: "join", viewerName: "Sam" } },
      "viewer-auth",
    );
    for (let i = 0; i < ScreenShareRelay.MAX_SIGNALS_PER_SESSION; i++) yield* send;
    assert.strictEqual(yield* failureReason(send), "rate-limited");
  }).pipe(Effect.scoped),
);

it.effect("forbids peers from forging relay-only end reasons", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const host = yield* listen(relay, "host", "host-auth");
    yield* listen(relay, "viewer", "viewer-auth");
    for (const reason of [
      "host-stopped",
      "viewer-disconnected",
      "relay-closed",
      "sharing-disabled",
    ] as const) {
      const forged = {
        sessionId,
        to: "host",
        signal: { type: "end", reason },
      } as unknown as ScreenShareSendInput;
      assert.strictEqual(yield* failureReason(relay.send(forged, "viewer-auth")), "invalid-signal");
    }
    yield* relay.send(
      { sessionId, to: "host", signal: { type: "end", reason: "viewer-left" } },
      "viewer-auth",
    );
    const delivered = yield* Queue.take(host.received);
    assert.deepStrictEqual(delivered.signal, { type: "end", reason: "viewer-left" });
  }).pipe(Effect.scoped),
);

it.effect("resets the signal budget when the viewer leaves for the next viewer", () =>
  Effect.gen(function* () {
    const relay = yield* ScreenShareRelay.make;
    const host = yield* listen(relay, "host", "host-auth");
    const viewer = yield* listen(relay, "viewer", "viewer-auth");
    const join: ScreenShareSendInput = {
      sessionId,
      to: "host",
      signal: { type: "join", viewerName: "Sam" },
    };
    for (let i = 0; i < ScreenShareRelay.MAX_SIGNALS_PER_SESSION; i++) {
      yield* relay.send(join, "viewer-auth");
      yield* Queue.take(host.received);
    }
    assert.strictEqual(yield* failureReason(relay.send(join, "viewer-auth")), "rate-limited");

    yield* Fiber.interrupt(viewer.fiber);
    const dropped = yield* Queue.take(host.received);
    assert.deepStrictEqual(dropped.signal, { type: "end", reason: "viewer-disconnected" });

    const again = yield* listen(relay, "viewer", "viewer-auth");
    yield* relay.send(join, "viewer-auth");
    const delivered = yield* Queue.take(host.received);
    assert.deepStrictEqual(delivered.signal, { type: "join", viewerName: "Sam" });
    yield* Fiber.interrupt(again.fiber);
  }).pipe(Effect.scoped),
);
