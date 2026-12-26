import { SecretProviderKind } from "@t3tools/contracts";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

/**
 * Always `{}`: the access token and server address belong to the server's host, so an entry that
 * carries any key, such as a pasted token, is refused rather than saved in settings.
 */
export const BitwardenSecretProviderConfig = Schema.Record(Schema.String, Schema.Never);
export type BitwardenSecretProviderConfig = typeof BitwardenSecretProviderConfig.Type;

// The id is a CLI argument, so nothing but a UUID may pass.
const SECRET_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("bitwarden_secrets_manager"),
  label: "Bitwarden Secrets Manager",
  configSchema: BitwardenSecretProviderConfig,
  isReference: (reference) => SECRET_ID.test(reference),
  referencePlaceholder: "00000000-0000-0000-0000-000000000000",
  invalidReferenceMessage: "Use the secret's ID from Bitwarden Secrets Manager.",
});
