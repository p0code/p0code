import { classifyCertificateFailure } from "@t3tools/relay-tunnel/errors";
import * as DateTime from "effect/DateTime";

const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA",
]);
const HOSTNAME_ERROR_CODES = new Set(["ERR_TLS_CERT_ALTNAME_INVALID"]);
const PROTOCOL_ERROR_CODES = new Set(["ERR_SSL_WRONG_VERSION_NUMBER", "EPROTO"]);

function detail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

function codeOf(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "";
}

/** Turns a tunnel error into the one thing its owner has to check, without leaking credentials. */
export function describeRelayConnectionError(error: unknown, relayUrl: string): string {
  const host = new URL(relayUrl).hostname;
  const code = codeOf(error);
  const message = detail(error);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return `DNS for ${host} does not point at the relay. Check the relay URL and its DNS record.`;
  if (/handshake has timed out/i.test(message))
    return `Could not reach ${host} on port 443. Check the relay address and that port 443 is forwarded.`;
  if (/before secure TLS connection was established/i.test(message))
    return `The relay at ${host} has no certificate yet, or dropped the TLS handshake. Run \`hhh-relay doctor\` on the relay and check its log.`;
  if (HOSTNAME_ERROR_CODES.has(code) || /altname|does not match certificate/i.test(message))
    return `The relay's certificate does not cover ${host}. Use the relay's public HTTPS origin.`;
  if (PROTOCOL_ERROR_CODES.has(code) || /wrong version number|EPROTO/i.test(message))
    return `Port 443 at ${host} is not speaking TLS. Check the relay URL and that no proxy intercepts HTTPS.`;
  if (TLS_CODES.has(code) || classifyCertificateFailure(message) === "tls")
    return `TLS verification failed for ${host}. If the relay uses a private CA, add it with T3CODE_RELAY_CA_CERT; otherwise check the relay's certificate.`;
  if (code === "ECONNREFUSED")
    return `The relay at ${host} refused the connection. Is it running and is port 443 forwarded?`;
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH")
    return `Could not reach ${host} (${code}). Check the relay address and your network.`;
  if (/Unexpected server response: 429/.test(message))
    return `The relay is rate-limiting connections from this environment. It will retry automatically.`;
  if (
    /Unexpected server response: 401|Unexpected server response: 403|Authentication rejected|closed the connection \(1008\)/.test(
      message,
    )
  )
    return `The relay rejected this environment. Link it again with a new enrollment token.`;
  if (/Unexpected server response: 404/.test(message))
    return `The relay does not understand this p0code version. Update the relay and try again.`;
  return `Relay connection failed: ${message}`;
}

/** The certificate failure a person can fix, plus when the environment tries again. */
export function describeRelayCertificateError(
  error: unknown,
  host: string,
  retryAt?: number,
): string {
  const message = detail(error);
  const retry =
    retryAt === undefined
      ? ""
      : ` Retrying at ${DateTime.formatIso(DateTime.makeUnsafe(retryAt))}.`;
  switch (classifyCertificateFailure(message)) {
    case "dns":
      return `DNS for ${host} does not point at the relay, so the certificate cannot be issued.${retry}`;
    case "port80":
      return `Port 80 for ${host} is not reachable through the relay, so the certificate challenge failed.${retry}`;
    case "rate-limited":
      return `Let's Encrypt rate-limited ${host}.${retry}`;
    case "tls":
      return `TLS error while requesting a certificate for ${host}: ${message}${retry}`;
    default:
      return `Certificate request for ${host} failed: ${message}${retry}`;
  }
}
