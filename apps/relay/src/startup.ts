import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import { classifyCertificateFailure } from "@t3tools/relay-tunnel/errors";

/** DNS names are case-insensitive and the certificate manager requires no trailing dot. */
export function normalizeRelayHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** Local DNS checks do not hit ACME rate limits, so retry much faster than ACME backoff. */
export function dnsRetryDelay(attempt: number): number {
  return Math.min(60_000, 10_000 * 2 ** Math.min(Math.max(attempt, 0), 4));
}

export function parseDeployOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((value) => {
      if (value.length > 256)
        throw new Error("RELAY_DEPLOY_SERVERS requires comma-separated HTTPS origins");
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new Error("RELAY_DEPLOY_SERVERS requires comma-separated HTTPS origins");
      }
      if (
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== "" ||
        value.includes("?") ||
        value.includes("#")
      )
        throw new Error("RELAY_DEPLOY_SERVERS requires comma-separated HTTPS origins");
      return url.origin;
    })
    .slice(0, 32);
}

/**
 * `<docs placeholder>` is the value copied from the runbook. RFC 2606 reserves example.com,
 * example.net and example.org, so none of them can belong to a relay operator.
 */
export function isDocumentationRelayHost(host: string): boolean {
  return /(^|\.)example\.(com|net|org)$/.test(normalizeRelayHost(host));
}

export function relayHostProblem(host: string): string | undefined {
  const value = normalizeRelayHost(host);
  if (isDocumentationRelayHost(value))
    return `RELAY_HOST is still the documentation placeholder (${host}). Set it to the relay's real hostname, such as relay.mycompany.com.`;
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(value) || value.includes(".."))
    return `RELAY_HOST ${host} is not a valid hostname. Use the relay's public DNS name.`;
  return undefined;
}

export async function relayDnsProblem(host: string): Promise<string | undefined> {
  try {
    const addresses = await NodeDnsPromises.lookup(host, { all: true });
    if (addresses.length > 0) return undefined;
  } catch {
    // Reported below with the one action that fixes it.
  }
  return `DNS for ${host} does not resolve. Point its A/AAAA record at this server; a certificate cannot be ordered until it does.`;
}

function detail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

export function describeRelayCertificateError(
  error: unknown,
  host: string,
  retryAt: number,
): string {
  const message = detail(error);
  const retry = `Retrying at ${new Date(retryAt).toISOString()}.`;
  switch (classifyCertificateFailure(message)) {
    case "dns":
      return `DNS for ${host} does not point here, so Let's Encrypt cannot validate it. ${retry}`;
    case "port80":
      return `Port 80 at ${host} is not reachable, so the HTTP-01 challenge failed. Forward TCP 80 to this machine. ${retry}`;
    case "rate-limited":
      return `Let's Encrypt rate-limited ${host}. ${retry}`;
    case "tls":
      return `TLS error while requesting a certificate for ${host}: ${message} ${retry}`;
    default:
      return `Certificate request for ${host} failed: ${message} ${retry}`;
  }
}

/** A direct TCP probe from this machine; NAT hairpinning can make a working port look closed. */
export function probePort(
  host: string,
  port: number,
  timeoutMs = 5_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = NodeNet.connect({ host, port });
    const finish = (problem?: string): void => {
      socket.destroy();
      resolve(problem);
    };
    socket.setTimeout(timeoutMs, () =>
      finish(`Port ${port} at ${host} did not answer within ${timeoutMs / 1000}s.`),
    );
    socket.once("connect", () => finish());
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(
        error.code === "ECONNREFUSED"
          ? `Port ${port} at ${host} refused the connection. Is the relay running and the port forwarded?`
          : `Port ${port} at ${host} is not reachable (${error.code ?? error.message}).`,
      ),
    );
  });
}
