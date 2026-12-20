import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { probePort, relayDnsProblem, relayHostProblem } from "./startup.ts";

export interface RelayDoctorOptions {
  relayHost: string;
  certDir: string;
  httpPort: number;
  tlsPort: number;
  cert?: string;
}

async function checkCertificate(
  options: RelayDoctorOptions,
): Promise<{ ok: boolean; message: string }> {
  let pem: string;
  if (options.cert) {
    try {
      pem = await NodeFSP.readFile(options.cert, "utf8");
    } catch {
      return { ok: false, message: `The certificate at ${options.cert} cannot be read.` };
    }
  } else {
    const path = NodePath.join(options.certDir, `${options.relayHost}.json`);
    try {
      const stored: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
      if (
        !stored ||
        typeof stored !== "object" ||
        !("cert" in stored) ||
        typeof stored.cert !== "string"
      )
        return { ok: false, message: `The certificate file ${path} is not readable JSON.` };
      pem = stored.cert;
    } catch {
      return {
        ok: false,
        message: `No certificate for ${options.relayHost} in ${path} yet. Start the relay and check the log.`,
      };
    }
  }
  try {
    const parsed = new NodeCrypto.X509Certificate(pem);
    if (!parsed.checkHost(options.relayHost))
      return { ok: false, message: `The certificate does not cover ${options.relayHost}.` };
    const expiresAt = Date.parse(parsed.validTo);
    if (expiresAt <= Date.now())
      return {
        ok: false,
        message: `The certificate expired at ${new Date(expiresAt).toISOString()}.`,
      };
    return {
      ok: true,
      message: `Certificate for ${options.relayHost} is valid until ${new Date(expiresAt).toISOString()}.`,
    };
  } catch {
    return { ok: false, message: "The certificate is not a valid PEM certificate." };
  }
}

/** Prints one line per check and returns whether the relay looks ready to order a certificate. */
export async function runRelayDoctor(options: RelayDoctorOptions): Promise<boolean> {
  const problems: string[] = [];
  const report = (ok: boolean, message: string): void => {
    if (!ok) problems.push(message);
    console.log(`${ok ? "ok  " : "fail"}  ${message}`);
  };

  const hostProblem = relayHostProblem(options.relayHost);
  report(hostProblem === undefined, hostProblem ?? `Relay host ${options.relayHost}`);

  const dnsProblem = await relayDnsProblem(options.relayHost);
  report(dnsProblem === undefined, dnsProblem ?? `${options.relayHost} resolves.`);

  for (const port of [options.httpPort, options.tlsPort]) {
    const problem = await probePort(options.relayHost, port);
    report(problem === undefined, problem ?? `Port ${port} at ${options.relayHost} is reachable.`);
  }

  if (!hostProblem && !dnsProblem) {
    const route = await challengeRouteProblem(options.relayHost, options.httpPort);
    report(!route, route ?? "HTTP-01 reaches the relay without redirection.");
  }
  const certificate = await checkCertificate(options);
  report(certificate.ok, certificate.message);

  if (problems.length > 0) {
    console.log("\nFix the items marked fail, then run the relay again.");
    return false;
  }
  console.log("\nDNS, ports and certificate look ready.");
  return true;
}

// An open TCP port may be an unrelated proxy. Exercise the same HTTP-01 path
// as the CA without following a redirect back to a not-yet-issued certificate.
export async function challengeRouteProblem(
  host: string,
  port: number,
): Promise<string | undefined> {
  const url = `http://${host}:${port}/.well-known/acme-challenge/p0code-${NodeCrypto.randomUUID()}`;
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    if (response.status === 404 && response.headers.get("x-p0code-relay") === "http-01") return;
    const reason =
      response.status >= 300 && response.status < 400
        ? "redirected"
        : "answered by another service";
    return `HTTP-01 for ${host} was ${reason} (HTTP ${response.status}). Route the relay and its subdomains directly to relay port 80 before any HTTPS redirect. Use TLS passthrough on 443.`;
  } catch {
    return `The HTTP-01 route for ${host} on port ${port} did not answer. Check forwarding and NAT loopback.`;
  }
}
