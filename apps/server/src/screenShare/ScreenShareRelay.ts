/**
 * Relays screen-share pairing signals between the host and one viewer of a session
 * (docs/internals/19_screen-share.md). It holds no media and grants nothing: the host's desktop
 * panel accepts the viewer, approves sharing a source, and approves each computer-use action.
 * Sessions live only as long as the host's subscription; nothing is stored.
 */
import {
  isScreenSharePeerEndReason,
  type ScreenShareDelivery,
  type ScreenShareEndReason,
  ScreenShareRelayError,
  type ScreenShareRole,
  type ScreenShareSendInput,
  type ScreenShareSessionId,
  type ScreenShareSubscribeInput,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A whole pairing needs a join, an offer, an answer and an end; this leaves room for retries. */
export const MAX_SIGNALS_PER_SESSION = 32;
const MAX_SESSIONS = 16;

type Peer = {
  readonly authSession: string;
  readonly queue: Queue.Queue<ScreenShareDelivery, ScreenShareRelayError | Cause.Done>;
};
type Session = { host: Peer; viewer: Peer | undefined; signals: number };

export class ScreenShareRelay extends Context.Service<
  ScreenShareRelay,
  {
    readonly subscribe: (
      input: ScreenShareSubscribeInput,
      authSessionId: string,
    ) => Stream.Stream<ScreenShareDelivery, ScreenShareRelayError>;
    readonly send: (
      input: ScreenShareSendInput,
      authSessionId: string,
    ) => Effect.Effect<void, ScreenShareRelayError>;
    /** Ends every live session when sharing is disabled, including active pairings. */
    readonly stopAll: (reason?: ScreenShareEndReason) => Effect.Effect<void>;
  }
>()("p0/screenShare/ScreenShareRelay") {}

export const make = Effect.sync(() => {
  const sessions = new Map<ScreenShareSessionId, Session>();
  // What the host sees of who sent a signal: a short tag per authenticated session, which says
  // nothing about the session's credentials and stays the same while this server runs.
  const tags = new Map<string, string>();
  const sessionTag = (authSessionId: string) => {
    let tag = tags.get(authSessionId);
    if (!tag) {
      tag = "client-" + (tags.size + 1);
      tags.set(authSessionId, tag);
    }
    return tag;
  };

  const relayEnd = (reason: ScreenShareEndReason): ScreenShareDelivery => ({
    fromSession: "relay",
    signal: { type: "end", reason },
  });

  const endPeer = (peer: Peer, reason: ScreenShareEndReason) => {
    Queue.offerUnsafe(peer.queue, relayEnd(reason));
    Queue.endUnsafe(peer.queue);
  };

  const join = (
    sessionId: ScreenShareSessionId,
    role: ScreenShareRole,
    peer: Peer,
  ): Effect.Effect<void, ScreenShareRelayError> =>
    Effect.suspend(() => {
      const session = sessions.get(sessionId);
      if (role === "host") {
        if (session) return Effect.fail(new ScreenShareRelayError({ reason: "taken" }));
        if (sessions.size >= MAX_SESSIONS)
          return Effect.fail(new ScreenShareRelayError({ reason: "busy" }));
        sessions.set(sessionId, { host: peer, viewer: undefined, signals: 0 });
        return Effect.void;
      }
      if (!session) return Effect.fail(new ScreenShareRelayError({ reason: "not-found" }));
      // One viewer at a time, and the host cannot watch itself through the relay.
      if (session.viewer || session.host.authSession === peer.authSession)
        return Effect.fail(new ScreenShareRelayError({ reason: "taken" }));
      session.viewer = peer;
      return Effect.void;
    });

  const leave = (sessionId: ScreenShareSessionId, role: ScreenShareRole, peer: Peer) =>
    Effect.sync(() => {
      const session = sessions.get(sessionId);
      if (!session) return;
      if (role === "host" && session.host === peer) {
        sessions.delete(sessionId);
        if (session.viewer) endPeer(session.viewer, "host-stopped");
      } else if (role === "viewer" && session.viewer === peer) {
        session.viewer = undefined;
        // A new viewer starts with a fresh signal budget after the last one leaves or drops.
        session.signals = 0;
        // A dropped viewer revokes the host's active share, as an explicit leave does.
        Queue.offerUnsafe(session.host.queue, relayEnd("viewer-disconnected"));
      }
    });

  const subscribe: ScreenShareRelay["Service"]["subscribe"] = (input, authSessionId) =>
    Stream.callback<ScreenShareDelivery, ScreenShareRelayError>((queue) => {
      const peer: Peer = { authSession: authSessionId, queue };
      return Effect.acquireRelease(join(input.sessionId, input.role, peer), () =>
        leave(input.sessionId, input.role, peer),
      ).pipe(
        Effect.tap(() => Queue.offer(queue, { fromSession: "relay", signal: { type: "ready" } })),
      );
    });

  const send: ScreenShareRelay["Service"]["send"] = (input, authSessionId) =>
    Effect.suspend(() => {
      const session = sessions.get(input.sessionId);
      if (!session) return Effect.fail(new ScreenShareRelayError({ reason: "not-found" }));
      const sender = input.to === "host" ? session.viewer : session.host;
      const recipient = input.to === "host" ? session.host : session.viewer;
      // Only the session's own subscribers may speak in it.
      if (!sender || sender.authSession !== authSessionId || !recipient)
        return Effect.fail(new ScreenShareRelayError({ reason: "not-found" }));
      // Relay closures and disconnects are relay-only; a peer may not forge them.
      if (input.signal.type === "end" && !isScreenSharePeerEndReason(input.signal.reason))
        return Effect.fail(new ScreenShareRelayError({ reason: "invalid-signal" }));
      if (++session.signals > MAX_SIGNALS_PER_SESSION)
        return Effect.fail(new ScreenShareRelayError({ reason: "rate-limited" }));
      Queue.offerUnsafe(recipient.queue, {
        fromSession: sessionTag(authSessionId),
        signal: input.signal,
      });
      return Effect.void;
    });

  const stopAll = (reason: ScreenShareEndReason = "sharing-disabled") =>
    Effect.sync(() => {
      const active = [...sessions.values()];
      sessions.clear();
      for (const session of active) {
        endPeer(session.host, reason);
        if (session.viewer) endPeer(session.viewer, reason);
      }
    });

  return ScreenShareRelay.of({ subscribe, send, stopAll });
});

export const layer = Layer.effect(ScreenShareRelay, make);
