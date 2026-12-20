import type { EnvironmentId, ScreenShareSessionId } from "@t3tools/contracts";

const PREFIX = "p0share1";
const SESSION_ID = /^[A-Za-z0-9_-]{22,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_CODE_LENGTH = 512;

export interface DecodedScreenShareCode {
  readonly sessionId: ScreenShareSessionId;
  readonly environmentId: EnvironmentId;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL.test(value)) return null;
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

/** A fresh 128-bit capability session id; the share code carries it plus the host environment. */
export function createScreenShareSessionId(): ScreenShareSessionId {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes) as ScreenShareSessionId;
}

/** Encodes both the random session id and the host environment the viewer must subscribe on. */
export function encodeScreenShareCode(input: {
  readonly sessionId: ScreenShareSessionId;
  readonly environmentId: EnvironmentId;
}): string {
  const environment = encodeBase64Url(new TextEncoder().encode(input.environmentId));
  return `${PREFIX}.${input.sessionId}.${environment}`;
}

/** Strict parser: malformed, non-round-tripping or unknown-version codes are rejected. */
export function decodeScreenShareCode(raw: string): DecodedScreenShareCode | null {
  const code = raw.trim();
  if (code.length === 0 || code.length > MAX_CODE_LENGTH) return null;
  const parts = code.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const sessionId = parts[1] ?? "";
  const environment = parts[2] ?? "";
  if (!SESSION_ID.test(sessionId)) return null;
  const bytes = decodeBase64Url(environment);
  if (bytes === null) return null;
  try {
    const environmentId = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (environmentId.length === 0 || environmentId.trim() !== environmentId) return null;
    return {
      sessionId: sessionId as ScreenShareSessionId,
      environmentId: environmentId as EnvironmentId,
    };
  } catch {
    return null;
  }
}
