// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type { RelayUser } from "./state.ts";

/**
 * A setup link carries the relay origin and a one-time enrollment token in the fragment, so
 * pasting one string links a machine. Browsers never send the fragment to the relay.
 */
export function relaySetupLink(relayHost: string, token: string): string {
  return `https://${relayHost}/#enroll=${encodeURIComponent(token)}`;
}

/** With one active account, links belong to it so machines can find each other. */
export function defaultConnectUser(users: readonly RelayUser[]): string | undefined {
  const active = users.filter((user) => !user.disabled);
  if (active.length <= 1) return active[0]?.username;
  throw new Error(
    `Several relay accounts exist. Choose one with --user (${active.map((user) => user.username).join(", ")}).`,
  );
}

/** 24 base64url characters: 144 random bits, well past the 12-character minimum. */
export function generatePassword(): string {
  return NodeCrypto.randomBytes(18).toString("base64url");
}
