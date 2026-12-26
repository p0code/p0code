import { relayRequest, type RelayRequestOptions } from "./auth.ts";

/**
 * Relay operator requests. A one-time code from `p0relay admin` opens a short session; the
 * environment's enrollment key grants none of this.
 */
export interface RelayUpdateAttempt {
  readonly id: string;
  readonly state: "pending" | "running" | "done" | "failed";
  readonly target: string;
  readonly error?: string;
}
export interface RelayUpdateReport {
  readonly version: string | null;
  readonly update: RelayUpdateAttempt | null;
}

/** The relay answered and refused. Connection failures are `RelayEnrollmentError`s. */
export class RelayOperatorError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RelayOperatorError";
    this.status = status;
  }
}

const STATES = ["pending", "running", "done", "failed"] as const;

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
const field = (value: unknown, name: string): unknown =>
  value && typeof value === "object" ? Reflect.get(value, name) : undefined;
/** Relay text ends up in the app, so it is kept to one short line. */
const line = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim()
    ? value.replace(/\s+/g, " ").trim().slice(0, 300)
    : undefined;

function parseAttempt(value: unknown): RelayUpdateAttempt | null {
  const [id, target] = [field(value, "id"), field(value, "target")];
  const state = STATES.find((entry) => entry === field(value, "state"));
  if (typeof id !== "string" || typeof target !== "string" || !state) return null;
  const error = line(field(value, "error"));
  return { id, target, state, ...(error ? { error } : {}) };
}

export async function openOperatorSession(
  relayUrl: string,
  code: string,
  options: RelayRequestOptions = {},
): Promise<string> {
  const url = new URL("/_hhh/operator/session", relayUrl);
  const response = await relayRequest(url, { code }, options);
  const token = field(parseJson(response.body), "token");
  if (response.status !== 201 || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new RelayOperatorError(
      response.status,
      response.status === 401
        ? "Invalid or expired operator code. Get a new update code in the relay portal or run `p0relay admin`."
        : response.status === 429
          ? "Too many attempts. Wait a minute and try again."
          : "The relay did not accept the operator sign-in.",
    );
  return token;
}

export async function closeOperatorSession(
  relayUrl: string,
  token: string,
  options: RelayRequestOptions = {},
): Promise<void> {
  const url = new URL("/_hhh/operator/session", relayUrl);
  await relayRequest(url, undefined, { ...options, method: "DELETE", bearer: token });
}

export async function requestRelayUpdate(
  relayUrl: string,
  token: string,
  version: string,
  options: RelayRequestOptions = {},
): Promise<RelayUpdateAttempt> {
  const url = new URL("/_hhh/operator/update", relayUrl);
  const response = await relayRequest(url, { version }, { ...options, bearer: token });
  const body = parseJson(response.body);
  const attempt = response.status === 202 ? parseAttempt(body) : null;
  if (!attempt)
    throw new RelayOperatorError(
      response.status,
      line(field(body, "error")) ?? "The relay refused the update.",
    );
  return attempt;
}

export async function readRelayUpdate(
  relayUrl: string,
  token: string,
  options: RelayRequestOptions = {},
): Promise<RelayUpdateReport> {
  const url = new URL("/_hhh/operator/update", relayUrl);
  const response = await relayRequest(url, undefined, {
    ...options,
    method: "GET",
    bearer: token,
  });
  if (response.status !== 200)
    throw new RelayOperatorError(response.status, "The relay did not report the update.");
  const body = parseJson(response.body);
  const version = field(body, "version");
  return {
    version: typeof version === "string" ? version : null,
    update: parseAttempt(field(body, "update")),
  };
}
