/**
 * The digest of a p0deploy config as approval cards and deploys compare it. Both sides use this
 * one function so a held approval and the provider cannot disagree about the config's shape.
 */
import * as P0Deploy from "@t3tools/p0deploy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

const encodeConfig = Schema.encodeEffect(P0Deploy.DeployConfig);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const p0deployConfigHash = Effect.fn("p0deployConfigHash")(function* (
  config: P0Deploy.DeployConfig,
) {
  const encoded = yield* encodeConfig(config);
  const canonical = yield* encodeJson(encoded);
  const digester = yield* Digest.Digest;
  return yield* digester.digestHex(Digest.sha256, new TextEncoder().encode(canonical));
});
