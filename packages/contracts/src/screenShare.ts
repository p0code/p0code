import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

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

const ViewerName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** Signals the authenticated relay carries between the host and one viewer. */
export const ScreenShareSignal = Schema.Union([
  /** Viewer asks the host to view. */
  Schema.Struct({ type: Schema.Literal("join"), viewerName: ViewerName }),
  /** Host accepted the viewer and chose a source: the complete, non-trickled offer. */
  Schema.Struct({ type: Schema.Literal("offer"), sdp: Sdp }),
  Schema.Struct({ type: Schema.Literal("answer"), sdp: Sdp }),
  Schema.Struct({ type: Schema.Literal("end"), reason: ScreenShareEndReason }),
]);
export type ScreenShareSignal = typeof ScreenShareSignal.Type;

/** A signal as delivered: the relay stamps who sent it, which the sender cannot choose. */
export const ScreenShareDelivery = Schema.Struct({
  /** A short, stable tag for the sender's authenticated session, shown to the host. */
  fromSession: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  signal: Schema.Union([
    ScreenShareSignal,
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

export const ScreenShareSendInput = Schema.Struct({
  sessionId: ScreenShareSessionId,
  /** The role that receives this signal. */
  to: ScreenShareRole,
  signal: ScreenShareSignal,
});
export type ScreenShareSendInput = typeof ScreenShareSendInput.Type;

export const ScreenShareRelayFailureReason = Schema.Literals([
  "disabled",
  "not-found",
  "taken",
  "busy",
  "rate-limited",
]);
export type ScreenShareRelayFailureReason = typeof ScreenShareRelayFailureReason.Type;

const RELAY_FAILURE_MESSAGES: Record<ScreenShareRelayFailureReason, string> = {
  disabled: "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
  "not-found": "No one is sharing with that code.",
  taken: "Someone else already has that role in this share.",
  busy: "Too many shares are open on this environment.",
  "rate-limited": "Too many messages. Try again in a moment.",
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
    input: ScreenShareSubscribeInput,
  }),
  Schema.Struct({
    type: Schema.Literal("send"),
    requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    input: ScreenShareSendInput,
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
]);
export type ScreenShareRelayEvent = typeof ScreenShareRelayEvent.Type;
