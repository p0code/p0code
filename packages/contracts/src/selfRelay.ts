import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const RelayPortAccess = Schema.Literals(["private", "link"]);
export type RelayPortAccess = typeof RelayPortAccess.Type;
export const RelayPort = Schema.Struct({
  port: PortSchema,
  access: RelayPortAccess,
  origin: Schema.String,
  expiresAt: Schema.Number,
});
export type RelayPort = typeof RelayPort.Type;
export const SelfRelayUpdate = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["pending", "running", "done", "failed"]),
  target: Schema.String,
  error: Schema.optionalKey(Schema.String),
});
export type SelfRelayUpdate = typeof SelfRelayUpdate.Type;
export const SelfRelayStatus = Schema.Struct({
  slug: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  linked: Schema.Boolean,
  connected: Schema.Boolean,
  relayUrl: Schema.NullOr(Schema.String),
  publicOrigin: Schema.NullOr(Schema.String),
  certificate: Schema.Literals(["unlinked", "pending", "ready", "error"]),
  /** TLS endpoint advertised by the last handshake, or the linked mode before it connects. */
  behindProxy: Schema.optionalKey(Schema.Boolean),
  /** The relay changed its TLS endpoint since enrollment. Linking again accepts the change. */
  tlsModeChanged: Schema.optionalKey(Schema.Boolean),
  /** The tunnel or certificate failure a person can act on; null when both are healthy. */
  problem: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  acmeAccountUri: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  caaRecords: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  publicHosts: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  publicDomain: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  accountName: Schema.optionalKey(Schema.String),
  accountPairingEnabled: Schema.optionalKey(Schema.Boolean),
  peerOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Live subsets of peerOrigins. Older relays only send the full list at handshake. */
  onlinePeerOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  pairablePeerOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  deployOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The connected relay's release; absent for older relays and builds that are not a release. */
  relayVersion: Schema.optionalKey(Schema.String),
  /** The relay's operator set it up to install releases from p0code. Grants nothing by itself. */
  relayCanUpdate: Schema.optionalKey(Schema.Boolean),
  /** The last relay update this environment asked for since it started. */
  relayUpdate: Schema.optionalKey(SelfRelayUpdate),
  ports: Schema.Array(RelayPort),
});
export type SelfRelayStatus = typeof SelfRelayStatus.Type;
export const SelfRelayStatusInput = Schema.Struct({ relayUrl: Schema.optionalKey(Schema.String) });
export const SelfRelayLink = Schema.Union([
  Schema.Struct({
    relayUrl: Schema.String,
    token: Schema.String,
    allowAccountPairing: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    relayUrl: Schema.String,
    username: Schema.String,
    password: Schema.String,
    allowAccountPairing: Schema.optionalKey(Schema.Boolean),
    desiredSlug: Schema.optionalKey(Schema.String),
  }),
]);
export type SelfRelayLink = typeof SelfRelayLink.Type;
/** `operatorCode` is a one-use relay portal update code or a local operator code. */
export const SelfRelayUpdateInput = Schema.Struct({
  /** The relay that was reviewed; refused when the environment has moved to another one. */
  relayUrl: Schema.String,
  /** A p0code release version without the leading `v`. */
  version: TrimmedNonEmptyString,
  operatorCode: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type SelfRelayUpdateInput = typeof SelfRelayUpdateInput.Type;
export const RelayExposePort = Schema.Struct({
  port: PortSchema,
  access: RelayPortAccess,
  expiresInSeconds: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 2592000 })),
});
export type RelayExposePort = typeof RelayExposePort.Type;
export const RelayPortLink = Schema.Struct({ url: Schema.String });

export class SelfRelayOperationError extends Schema.TaggedError<SelfRelayOperationError>()(
  "SelfRelayOperationError",
  { message: Schema.String },
) {}
