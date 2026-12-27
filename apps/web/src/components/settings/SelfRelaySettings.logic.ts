import { msg } from "gt-react";
import type { SelfRelayStatus } from "@t3tools/contracts";
import { m, type MessageResolver } from "~/i18n/messages";

export { parseRelaySetupInput, relayWorking } from "@t3tools/shared/relaySetup";

export type RelayCheck = {
  readonly id: "linked" | "tunnel" | "certificate";
  readonly state: "ok" | "waiting" | "failed";
  readonly label: string;
};

/** Where HTTPS ends, or null when the server has not said. */
export function relayTlsMode(
  status: Pick<SelfRelayStatus, "linked" | "acmeAccountUri" | "behindProxy">,
): "proxy" | "end-to-end" | null {
  if (!status.linked) return null;
  if (status.behindProxy !== undefined) return status.behindProxy ? "proxy" : "end-to-end";
  // An older server: only one that issues its own certificate reports an ACME account.
  return status.acmeAccountUri === null ? null : "end-to-end";
}

/** What to do about a failure whose own message, written by the server, does not say. */
export function relayRemedy(status: SelfRelayStatus, resolve: MessageResolver = m): string | null {
  const problem = status.problem ?? "";
  if (status.tlsModeChanged || /link (it|the relay) again/i.test(problem))
    return resolve(
      msg(
        "Choose Link again. Signing in with the relay account that linked this machine keeps its address. A setup link gives it a new one.",
      ),
    );
  if (status.certificate !== "error") return null;
  if (/^DNS for /.test(problem))
    return resolve(
      msg("Point the relay’s wildcard DNS record at the relay server, then check again."),
    );
  if (/^Port 80 /.test(problem))
    return resolve(msg("Open port 80 to the relay server, then check again."));
  if (/rate-limited/.test(problem))
    return resolve(msg("Nothing to change. This machine tries again when the limit ends."));
  return resolve(
    msg(
      "Check that the relay’s wildcard DNS record points at the relay server and that ports 80 and 443 are open.",
    ),
  );
}

export function relayChecks(
  status: SelfRelayStatus,
  resolve: MessageResolver = m,
): readonly RelayCheck[] {
  return [
    {
      id: "linked",
      state: status.linked ? "ok" : "waiting",
      label: status.linked
        ? resolve(msg`Linked to ${{ relayUrl: status.relayUrl ?? "" }}`)
        : resolve(msg("Waiting to link")),
    },
    {
      id: "tunnel",
      ...(status.connected
        ? { state: "ok", label: resolve(msg("Tunnel connected")) }
        : status.problem
          ? { state: "failed", label: resolve(msg("Tunnel connection failed")) }
          : { state: "waiting", label: resolve(msg("Tunnel reconnecting")) }),
    },
    {
      id: "certificate",
      ...(status.tlsModeChanged
        ? { state: "failed", label: resolve(msg("Relay TLS mode changed")) }
        : status.certificate === "ready"
          ? {
              state: "ok",
              label: resolve(
                relayTlsMode(status) === "proxy"
                  ? msg("HTTPS handled by the relay’s reverse proxy")
                  : msg("HTTPS ready for the tunnel"),
              ),
            }
          : status.certificate === "error"
            ? { state: "failed", label: resolve(msg("HTTPS certificate failed")) }
            : { state: "waiting", label: resolve(msg("HTTPS certificate pending")) }),
    },
  ];
}

export type RelayLinkFormState = {
  readonly advanced: boolean;
  readonly pending: boolean;
  readonly error: string | null;
};
export const initialRelayLinkFormState: RelayLinkFormState = {
  advanced: false,
  pending: false,
  error: null,
};
export function relayLinkFormReducer(
  state: RelayLinkFormState,
  action: { type: "start" | "success" | "toggle" } | { type: "failure"; error: string },
): RelayLinkFormState {
  if (action.type === "start") return { ...state, pending: true, error: null };
  if (action.type === "success") return { ...state, pending: false, error: null };
  if (action.type === "failure") return { ...state, pending: false, error: action.error };
  return state.pending ? state : { ...state, advanced: !state.advanced, error: null };
}
export function relayLinkErrorMessage(error: unknown, resolve: MessageResolver = m): string {
  const message = error instanceof Error ? error.message : "";
  switch (message) {
    case "Wrong username or password":
      return resolve(msg("Wrong username or password"));
    case "The relay slug or public key is already linked to another environment.":
      return resolve(msg("The relay slug or public key is already linked to another environment."));
    case "Enter an HTTPS relay URL (HTTP is allowed only on loopback).":
      return resolve(msg("Enter an HTTPS relay URL (HTTP is allowed only on loopback)."));
    case "The URL does not point at this relay. Use the relay's public HTTPS origin.":
      return resolve(
        msg("The URL does not point at this relay. Use the relay's public HTTPS origin."),
      );
    case "Could not reach the relay. Check the URL and your network connection.":
      return resolve(msg("Could not reach the relay. Check the URL and your network connection."));
    case "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).":
      return resolve(
        msg(
          "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).",
        ),
      );
    case "TLS verification failed for the relay. If it uses a private CA, add that CA with T3CODE_RELAY_CA_CERT; otherwise check the relay certificate.":
      return resolve(
        msg(
          "TLS verification failed for the relay. If it uses a private CA, add that CA with T3CODE_RELAY_CA_CERT; otherwise check the relay certificate.",
        ),
      );
    case "Port 443 is not speaking TLS. Check the relay URL and that no proxy is intercepting HTTPS.":
      return resolve(
        msg(
          "Port 443 is not speaking TLS. Check the relay URL and that no proxy is intercepting HTTPS.",
        ),
      );
    case "The enrollment token is invalid or expired. Create a new one on the relay.":
      return resolve(
        msg("The enrollment token is invalid or expired. Create a new one on the relay."),
      );
    case "The relay is running an older or incompatible version. Update it and try again.":
      return resolve(
        msg("The relay is running an older or incompatible version. Update it and try again."),
      );
    case "Too many attempts. Wait a minute and try again.":
      return resolve(msg("Too many attempts. Wait a minute and try again."));
    default:
      return resolve(msg("Could not link the relay. Check your relay settings and try again."));
  }
}
