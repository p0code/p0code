/** Why a certificate order failed, in terms a person can act on. */
export type CertificateFailure = "dns" | "port80" | "rate-limited" | "tls" | "unknown";

/**
 * ACME clients report the server's problem detail as a plain message, so the reason has to come
 * from the wording. Order matters: a rate limit or DNS problem is the cause behind the TLS noise.
 */
export function classifyCertificateFailure(message: string): CertificateFailure {
  if (/rate.?limit|too many failed authorizations|too many certificates/i.test(message))
    return "rate-limited";
  if (
    /urn:ietf:params:acme:error:dns|\bENOTFOUND\b|\bEAI_AGAIN\b|dns problem|no valid a records|NXDOMAIN/i.test(
      message,
    )
  )
    return "dns";
  if (
    /urn:ietf:params:acme:error:tls|ERR_TLS|CERT_|self[- ]signed|unable to verify|altname|handshake/i.test(
      message,
    )
  )
    return "tls";
  if (
    /urn:ietf:params:acme:error:connection|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|connection refused|timed? ?out|timeout|unreachable/i.test(
      message,
    )
  )
    return "port80";
  return "unknown";
}

export interface CertificateRetryOptions {
  /** First wait after a failed order. Five minutes leaves room for four tries an hour. */
  baseMs?: number;
  /** Let's Encrypt counts failed validations per hour, so a slower retry is never useful. */
  capMs?: number;
}

/** Exponential backoff for failed certificate orders, capped so the process keeps retrying. */
export function certificateRetryDelay(
  attempt: number,
  options: CertificateRetryOptions = {},
): number {
  const base = options.baseMs ?? 300_000;
  const cap = options.capMs ?? 3_600_000;
  return Math.min(cap, base * 2 ** Math.min(Math.max(attempt, 0), 16));
}
