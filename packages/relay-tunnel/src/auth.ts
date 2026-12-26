import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeTls from "node:tls";

export function generateEnvironmentKeyPair(): { publicKey: string; privateKey: string } {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function message(relayHost: string, slug: string, nonce: string): Buffer {
  if ([relayHost, slug, nonce].some((value) => !value || value.includes("|")))
    throw new Error("Invalid handshake fields");
  return Buffer.from(`hhh-relay/v1|${relayHost}|${slug}|${nonce}`);
}
export function validatePublicKey(pem: string): void {
  if (NodeCrypto.createPublicKey(pem).asymmetricKeyType !== "ed25519")
    throw new Error("Expected Ed25519 public key");
}
export function signHandshake(
  privateKey: string,
  relayHost: string,
  slug: string,
  nonce: string,
): string {
  const key = NodeCrypto.createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 private key");
  return NodeCrypto.sign(null, message(relayHost, slug, nonce), key).toString("base64url");
}
export function verifyHandshake(
  publicKey: string,
  relayHost: string,
  slug: string,
  nonce: string,
  signature: string,
): boolean {
  try {
    validatePublicKey(publicKey);
    return NodeCrypto.verify(
      null,
      message(relayHost, slug, nonce),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export class HandshakeChallenge {
  readonly nonce = NodeCrypto.randomBytes(32).toString("base64url");
  private used = false;
  private readonly relayHost: string;
  private readonly expiresAt: number;
  constructor(relayHost: string, expiresAt = Date.now() + 10_000) {
    this.relayHost = relayHost;
    this.expiresAt = expiresAt;
  }
  verify(publicKey: string, slug: string, signature: string): boolean {
    if (this.used) return false;
    this.used = true;
    return (
      Date.now() < this.expiresAt &&
      verifyHandshake(publicKey, this.relayHost, slug, this.nonce, signature)
    );
  }
}

export interface Enrollment {
  slug: string;
  relayHost: string;
  behindProxy?: boolean;
}
export type RelayEnrollmentFailure =
  | "url"
  | "host"
  | "unconfigured"
  | "credentials"
  | "conflict"
  | "network"
  | "tls"
  | "not-tls"
  | "token"
  | "version"
  | "rate-limited"
  | "response";

export class RelayEnrollmentError extends Error {
  readonly reason: RelayEnrollmentFailure;
  readonly retryAfterMs: number | undefined;
  constructor(reason: RelayEnrollmentFailure, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "RelayEnrollmentError";
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
  }
}

export const isRelayEnrollmentError = (value: unknown): value is RelayEnrollmentError =>
  value instanceof RelayEnrollmentError;

export interface RelayRequestOptions {
  /** Extra CA for the relay's control-channel certificate, from T3CODE_RELAY_CA_CERT. */
  ca?: string | Buffer;
  /** Total request deadline. Socket idleness alone lets a trickling relay hold the link lock. */
  timeoutMs?: number;
}

const TLS_ERROR_CODES = new Set([
  "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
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

function requestFailure(error: unknown): RelayEnrollmentError {
  if (isRelayEnrollmentError(error)) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  const message = error instanceof Error ? error.message : String(error);
  if (HOSTNAME_ERROR_CODES.has(code)) return new RelayEnrollmentError("host", message);
  if (PROTOCOL_ERROR_CODES.has(code)) return new RelayEnrollmentError("not-tls", message);
  if (TLS_ERROR_CODES.has(code) || /certificate|\bTLS\b|\bSSL\b/i.test(message))
    return new RelayEnrollmentError("tls", message);
  return new RelayEnrollmentError("network", message);
}

export function enrollmentFailureReason(
  status: number,
  kind: "token" | "account",
): RelayEnrollmentFailure {
  if (status === 404) return kind === "account" ? "unconfigured" : "version";
  if (status === 429) return "rate-limited";
  if (status === 401) return kind === "account" ? "credentials" : "token";
  if (status === 403) return "token";
  if (status === 409) return "conflict";
  if (status === 400) return kind === "token" ? "token" : "response";
  return "response";
}

function retryAfterMs(headers: NodeHttp.IncomingHttpHeaders): number | undefined {
  const header = Array.isArray(headers["retry-after"])
    ? headers["retry-after"][0]
    : headers["retry-after"];
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Sends one JSON request to the relay's own host. Redirects are never followed. */
export function relayRequest(
  url: URL,
  body: unknown,
  options: RelayRequestOptions & {
    readonly method?: "GET" | "POST" | "DELETE";
    readonly bearer?: string;
  },
): Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
      reject(
        new RelayEnrollmentError(
          "url",
          "Relay requests require HTTPS (HTTP is allowed only on loopback)",
        ),
      );
      return;
    }
    const payload = Buffer.from(body === undefined ? "" : JSON.stringify(body));
    const timeoutMs = options.timeoutMs ?? 15_000;
    const ca = options.ca === undefined ? undefined : [...NodeTls.rootCertificates, options.ca];
    const requestOptions: NodeHttps.RequestOptions = {
      method: options.method ?? "POST",
      headers: {
        ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
        "content-type": "application/json",
        "content-length": String(payload.length),
        accept: "application/json",
      },
      timeout: timeoutMs,
      agent: false,
      ...(ca === undefined ? {} : { ca }),
    };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const fail = (error: unknown): void => {
      clearTimeout(deadline);
      reject(requestFailure(error));
    };
    const handleResponse = (response: NodeHttp.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) {
          response.destroy(new RelayEnrollmentError("response", "Relay response was too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => {
        clearTimeout(deadline);
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        });
      });
      response.on("error", fail);
    };
    const request =
      url.protocol === "https:"
        ? NodeHttps.request(url, requestOptions, handleResponse)
        : NodeHttp.request(url, requestOptions, handleResponse);
    deadline = setTimeout(
      () => request.destroy(new RelayEnrollmentError("network", "Timed out reaching the relay")),
      timeoutMs,
    );
    deadline.unref();
    request.once("timeout", () =>
      request.destroy(new RelayEnrollmentError("network", "Timed out reaching the relay")),
    );
    request.on("error", fail);
    request.end(payload);
  });
}

function isLoopbackHost(hostname: string): boolean {
  const value = hostname.replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || /^127\./.test(value);
}

async function enrollment(
  url: URL,
  body: unknown,
  kind: "token" | "account",
  options: RelayRequestOptions,
): Promise<Enrollment> {
  const response = await relayRequest(url, body, options);
  if (response.status < 200 || response.status >= 300)
    throw new RelayEnrollmentError(
      enrollmentFailureReason(response.status, kind),
      `Relay enrollment failed (${response.status})`,
      retryAfterMs(response.headers),
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new RelayEnrollmentError("version", "Invalid enrollment response");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("slug" in parsed) ||
    typeof parsed.slug !== "string" ||
    !("relayHost" in parsed) ||
    typeof parsed.relayHost !== "string"
  )
    throw new RelayEnrollmentError("version", "Invalid enrollment response");
  const behindProxy =
    "behindProxy" in parsed && typeof parsed.behindProxy === "boolean" && parsed.behindProxy;
  return {
    slug: parsed.slug,
    relayHost: parsed.relayHost.toLowerCase(),
    ...(behindProxy ? { behindProxy: true } : {}),
  };
}

export function enrollEnvironment(
  relayUrl: string,
  token: string,
  publicKey: string,
  desiredSlug?: string,
  options: RelayRequestOptions = {},
): Promise<Enrollment> {
  return enrollment(
    new URL("/_hhh/enroll", relayUrl),
    { token, publicKey, desiredSlug },
    "token",
    options,
  );
}

export function enrollEnvironmentAccount(
  relayUrl: string,
  input: { username: string; password: string; desiredSlug?: string },
  publicKey: string,
  options: RelayRequestOptions = {},
): Promise<Enrollment> {
  return enrollment(
    new URL("/_hhh/auth/enroll", relayUrl),
    {
      username: input.username,
      password: input.password,
      desiredSlug: input.desiredSlug,
      publicKey,
    },
    "account",
    options,
  );
}
