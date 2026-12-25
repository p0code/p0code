import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import { probePort, relayDnsProblem, relayHostProblem } from "./startup.ts";

export interface RelayDoctorOptions {
  relayHost: string;
  certDir: string;
  httpPort: number;
  tlsPort: number;
  cert?: string;
  behindProxy?: boolean;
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

// Use the configured trust chain for private installations. Never follow redirects.
export async function healthProblem(options: RelayDoctorOptions): Promise<string | undefined> {
  const ca = options.cert ? await NodeFSP.readFile(options.cert) : undefined;
  return new Promise((resolve) => {
    const request = NodeHttps.get(
      {
        hostname: options.relayHost,
        port: options.tlsPort,
        path: "/healthz",
        signal: AbortSignal.timeout(5000),
        ...(ca ? { ca, allowPartialTrustChain: true } : {}),
      },
      (response) => {
        const wrong = options.behindProxy
          ? `HTTPS did not return the relay health response. Point your reverse proxy host for ${options.relayHost} at the relay HTTP port.`
          : "HTTPS did not return the relay health response. Check TLS passthrough on port 443.";
        if (response.statusCode !== 200 || response.headers["x-p0code-relay"] !== "health") {
          response.destroy();
          resolve(wrong);
          return;
        }
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 16) {
            resolve(wrong);
            response.destroy();
          }
        });
        response.on("error", () => resolve(wrong));
        response.on("end", () => resolve(body.trim() === "ok" ? undefined : wrong));
      },
    );
    request.on("error", () =>
      resolve(
        "Cannot verify the relay over HTTPS. Check the certificate, forwarding and NAT loopback.",
      ),
    );
  });
}

export async function proxyWildcardProblem(
  host: string,
  relayHost: string,
  tlsPort: number,
  cert?: string,
): Promise<string | undefined> {
  const ca = cert ? await NodeFSP.readFile(cert) : undefined;
  return new Promise((resolve) => {
    const request = NodeHttps.get(
      {
        hostname: host,
        port: tlsPort,
        path: "/",
        signal: AbortSignal.timeout(5000),
        ...(ca ? { ca, allowPartialTrustChain: true } : {}),
      },
      (response) => {
        response.resume();
        if (response.statusCode === 502 && response.headers["x-p0code-relay"] === "proxy") {
          resolve(undefined);
          return;
        }
        resolve(
          `Wildcard HTTPS for *.${relayHost} did not reach the relay (HTTP ${response.statusCode}). Add *.${relayHost} to the reverse proxy host pointing at the relay.`,
        );
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ERR_TLS_CERT_ALTNAME_INVALID") {
        resolve(
          `The reverse proxy certificate does not cover *.${relayHost}. Attach a wildcard certificate covering ${relayHost} and *.${relayHost}.`,
        );
        return;
      }
      resolve(
        `Wildcard HTTPS for *.${relayHost} failed (${error.message}). Check wildcard DNS, TLS certificate, and reverse proxy host.`,
      );
    });
  });
}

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

  if (options.behindProxy) {
    const tlsReachable = await probePort(options.relayHost, options.tlsPort);
    report(
      tlsReachable === undefined,
      tlsReachable ?? `Port ${options.tlsPort} at ${options.relayHost} is reachable.`,
    );
    if (!hostProblem && !dnsProblem) {
      const problem = await healthProblem(options);
      report(!problem, problem ?? "HTTPS reaches the relay through the reverse proxy.");
    }
    if (!hostProblem) {
      const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.relayHost}`;
      if (await relayDnsProblem(wildcard)) {
        report(false, `Add wildcard DNS for *.${options.relayHost} pointing at your proxy.`);
      } else {
        const problem = await proxyWildcardProblem(
          wildcard,
          options.relayHost,
          options.tlsPort,
          options.cert,
        );
        report(!problem, problem ?? `Wildcard HTTPS for *.${options.relayHost} reaches the relay.`);
      }
    }
    if (problems.length > 0) {
      console.log(
        "\nCheck failed items from outside your LAN too. A router without NAT loopback may block local checks.",
      );
      return false;
    }
    console.log("\nDNS, wildcard TLS, and reverse proxy routing look ready.");
    return true;
  }

  for (const port of [options.httpPort, options.tlsPort]) {
    const problem = await probePort(options.relayHost, port);
    report(problem === undefined, problem ?? `Port ${port} at ${options.relayHost} is reachable.`);
  }

  if (!hostProblem && !dnsProblem) {
    const route = await challengeRouteProblem(options.relayHost, options.httpPort);
    report(!route, route ?? "HTTP-01 reaches the relay without redirection.");
  }
  if (!hostProblem) {
    const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.relayHost}`;
    if (await relayDnsProblem(wildcard)) {
      report(false, `Add wildcard DNS for *.${options.relayHost} pointing at the relay.`);
    } else {
      const route = await challengeRouteProblem(wildcard, options.httpPort);
      report(!route, route ?? "Wildcard DNS and HTTP routing reach the relay.");
    }
  }
  const certificate = await checkCertificate(options);
  report(certificate.ok, certificate.message);

  if (certificate.ok && !hostProblem && !dnsProblem) {
    const problem = await healthProblem(options);
    report(!problem, problem ?? "HTTPS reaches the relay.");
  }
  if (problems.length > 0) {
    console.log(
      "\nCheck failed items from outside your LAN too. A router without NAT loopback may block local checks.",
    );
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
