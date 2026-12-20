import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PortSchema } from "./baseSchemas.ts";

export const RelayPortAccess = Schema.Literals(["private", "link"]);
export type RelayPortAccess = typeof RelayPortAccess.Type;
export const RelayPort = Schema.Struct({
  port: PortSchema,
  access: RelayPortAccess,
  origin: Schema.String,
  expiresAt: Schema.Number,
});
export type RelayPort = typeof RelayPort.Type;
export const SelfRelayStatus = Schema.Struct({
  slug: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  linked: Schema.Boolean,
  connected: Schema.Boolean,
  relayUrl: Schema.NullOr(Schema.String),
  publicOrigin: Schema.NullOr(Schema.String),
  certificate: Schema.Literals(["unlinked", "pending", "ready", "error"]),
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
  peerOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  deployOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  ports: Schema.Array(RelayPort),
});
export type SelfRelayStatus = typeof SelfRelayStatus.Type;
export const SelfRelayStatusInput = Schema.Struct({ relayUrl: Schema.optionalKey(Schema.String) });
export const SelfRelayLink = Schema.Union([
  Schema.Struct({ relayUrl: Schema.String, token: Schema.String }),
  Schema.Struct({
    relayUrl: Schema.String,
    username: Schema.String,
    password: Schema.String,
    desiredSlug: Schema.optionalKey(Schema.String),
  }),
]);
export type SelfRelayLink = typeof SelfRelayLink.Type;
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
