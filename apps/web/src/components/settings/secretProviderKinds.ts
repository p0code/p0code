import { BitwardenIcon, OnePasswordIcon, type Icon } from "../Icons";

/** The kinds of secret provider this build can set up, in the order the picker lists them. */
export const SECRET_PROVIDER_KINDS = {
  one_password: { name: "1Password", icon: OnePasswordIcon },
  bitwarden_secrets_manager: { name: "Bitwarden Secrets Manager", icon: BitwardenIcon },
} as const satisfies Record<string, { readonly name: string; readonly icon: Icon }>;
