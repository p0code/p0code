import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Authenticated signalling for desktop screen sharing (docs/internals/19_screen-share.md).
 * The server only relays complete SDP signals between signed-in clients; the host's own panel
 * accepts each viewer, and all media and computer-use grants stay local to the desktop clients.
 */

/** A random, unguessable pairing code; it is a capability, so 128 bits or more. */
export const ScreenShareSessionId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{22,64}$/),
).pipe(Schema.brand("ScreenShareSessionId"));
export type ScreenShareSessionId = typeof ScreenShareSessionId.Type;

export const ScreenShareRole = Schema.Literals(["host", "viewer"]);
export type ScreenShareRole = typeof ScreenShareRole.Type;

const Sdp = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64_000));
/** Why a relayed pairing ended. Codes, not text, so a peer cannot word host prompts. */
export const ScreenShareEndReason = Schema.Literals([
  "host-stopped",
  "host-declined",
  "view-request-unanswered",
  "viewer-left",
  "viewer-disconnected",
  "connection-lost",
  "connect-failed",
  "connect-timeout",
  "source-ended",
  "relay-closed",
  "sharing-disabled",
]);
export type ScreenShareEndReason = typeof ScreenShareEndReason.Type;

/**
 * End reasons a peer panel may send. Relay closures, disconnects and host stops are emitted only
 * by the relay itself, so a peer cannot forge them to make the other side believe the relay closed.
 */
export const ScreenSharePeerEndReason = Schema.Literals([
  "host-declined",
  "view-request-unanswered",
  "viewer-left",
  "connection-lost",
  "connect-failed",
  "connect-timeout",
  "source-ended",
]);
export type ScreenSharePeerEndReason = typeof ScreenSharePeerEndReason.Type;
export const isScreenSharePeerEndReason = Schema.is(ScreenSharePeerEndReason);

const ViewerName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

const ScreenShareJoinSignal = Schema.Struct({
  type: Schema.Literal("join"),
  viewerName: ViewerName,
});
const ScreenShareOfferSignal = Schema.Struct({ type: Schema.Literal("offer"), sdp: Sdp });
const ScreenShareAnswerSignal = Schema.Struct({ type: Schema.Literal("answer"), sdp: Sdp });

/** Signals a peer may send into the authenticated relay. */
export const ScreenSharePeerSignal = Schema.Union([
  /** Viewer asks the host to view. */
  ScreenShareJoinSignal,
  /** Host accepted the viewer and chose a source: the complete, non-trickled offer. */
  ScreenShareOfferSignal,
  ScreenShareAnswerSignal,
  Schema.Struct({ type: Schema.Literal("end"), reason: ScreenSharePeerEndReason }),
]);
export type ScreenSharePeerSignal = typeof ScreenSharePeerSignal.Type;

/** Backwards-compatible name for the signal a peer sends. */
export const ScreenShareSignal = ScreenSharePeerSignal;
export type ScreenShareSignal = ScreenSharePeerSignal;

/** A signal as delivered: the relay stamps who sent it, which the sender cannot choose. */
export const ScreenShareDelivery = Schema.Struct({
  /** A short, stable tag for the sender's authenticated session, shown to the host. */
  fromSession: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  signal: Schema.Union([
    ScreenShareJoinSignal,
    ScreenShareOfferSignal,
    ScreenShareAnswerSignal,
    /** From either peer or the relay; the relay alone may emit its closure reasons. */
    Schema.Struct({ type: Schema.Literal("end"), reason: ScreenShareEndReason }),
    /** From the relay only: this subscription is live and may send. */
    Schema.Struct({ type: Schema.Literal("ready") }),
  ]),
});
export type ScreenShareDelivery = typeof ScreenShareDelivery.Type;

export const ScreenShareSubscribeInput = Schema.Struct({
  sessionId: ScreenShareSessionId,
  role: ScreenShareRole,
});
export type ScreenShareSubscribeInput = typeof ScreenShareSubscribeInput.Type;

/** What the desktop share panel asks main to subscribe to, including the encoded environment. */
export const ScreenSharePanelSubscribeInput = Schema.Struct({
  sessionId: ScreenShareSessionId,
  role: ScreenShareRole,
  environmentId: EnvironmentId,
});
export type ScreenSharePanelSubscribeInput = typeof ScreenSharePanelSubscribeInput.Type;

export const ScreenShareSendInput = Schema.Struct({
  sessionId: ScreenShareSessionId,
  /** The role that receives this signal. */
  to: ScreenShareRole,
  signal: ScreenSharePeerSignal,
});
export type ScreenShareSendInput = typeof ScreenShareSendInput.Type;

export const ScreenShareRelayFailureReason = Schema.Literals([
  "disabled",
  "not-found",
  "taken",
  "busy",
  "rate-limited",
  "invalid-signal",
]);
export type ScreenShareRelayFailureReason = typeof ScreenShareRelayFailureReason.Type;

const RELAY_FAILURE_MESSAGES: Record<ScreenShareRelayFailureReason, string> = {
  disabled: "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
  "not-found": "No one is sharing with that code.",
  taken: "Someone else already has that role in this share.",
  busy: "Too many shares are open on this environment.",
  "rate-limited": "Too many messages. Try again in a moment.",
  "invalid-signal": "That pairing signal is not allowed.",
};

export class ScreenShareRelayError extends Schema.TaggedError<ScreenShareRelayError>()(
  "ScreenShareRelayError",
  { reason: ScreenShareRelayFailureReason },
) {
  override get message(): string {
    return RELAY_FAILURE_MESSAGES[this.reason];
  }
}

/**
 * Requests the desktop main process sends to the authenticated app renderer to carry one relay
 * subscription or signal over the renderer's existing env connection. No credentials cross this
 * bridge; the main renderer uses its established signed-in session.
 */
export const ScreenShareRelayCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("subscribe"),
    subscriptionId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    /** The environment selected by the share code; the subscription is pinned to it. */
    environmentId: EnvironmentId,
    input: ScreenShareSubscribeInput,
  }),
  Schema.Struct({
    type: Schema.Literal("send"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    /** The environment pinned by the matching active subscription. */
    environmentId: EnvironmentId,
    input: ScreenShareSendInput,
  }),
  Schema.Struct({
    type: Schema.Literal("host-environment"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    type: Schema.Literal("unsubscribe"),
    subscriptionId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  }),
]);
export type ScreenShareRelayCommand = typeof ScreenShareRelayCommand.Type;

/** Events the authenticated app renderer sends back to the desktop main process. */
export const ScreenShareRelayEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("delivery"),
    subscriptionId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    delivery: ScreenShareDelivery,
  }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    subscriptionId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    /** The relay's refusal, if it failed; null when the stream ended cleanly. */
    message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
  }),
  Schema.Struct({
    type: Schema.Literal("send-result"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    ok: Schema.Boolean,
    message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  }),
  Schema.Struct({
    type: Schema.Literal("host-environment-result"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    /** The connected environment a new host share code should pin to, or null when unavailable. */
    environmentId: Schema.NullOr(EnvironmentId),
    message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  }),
]);
export type ScreenShareRelayEvent = typeof ScreenShareRelayEvent.Type;
