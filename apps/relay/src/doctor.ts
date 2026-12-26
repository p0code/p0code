import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { probePort, relayDnsProblem, relayHostProblem } from "./startup.ts";

export interface RelayDoctorOptions {
  relayHost: string;
  certDir: string;
  httpPort: number;
  tlsPort: number;
  publicHttpPort?: number;
  publicTlsPort?: number;
  publicDomain?: string;
  cert?: string;
  behindProxy?: boolean;
  statePath?: string;
  allowSignup?: boolean;
}

export interface LocalHealthOptions {
  relayHost: string;
  httpPort?: number;
  tlsPort?: number;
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

function readHealthResponse(
  response: NodeHttp.IncomingMessage,
  wrongMessage: string,
  resolve: (problem: string | undefined) => void,
): void {
  if (response.statusCode !== 200 || response.headers["x-p0code-relay"] !== "health") {
    response.destroy();
    resolve(wrongMessage);
    return;
  }
  let body = "";
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => {
    body += chunk;
    if (body.length > 16) {
      resolve(wrongMessage);
      response.destroy();
    }
  });
  response.on("error", () => resolve(wrongMessage));
  response.on("end", () => resolve(body.trim() === "ok" ? undefined : wrongMessage));
}

/** Verifies the local relay listener (HTTP in behind-proxy mode, HTTPS in E2E mode). */
export async function localHealthProblem(options: LocalHealthOptions): Promise<string | undefined> {
  if (options.behindProxy) {
    const httpPort = options.httpPort ?? 80;
    return new Promise((resolve) => {
      const request = NodeHttp.get(
        {
          hostname: "127.0.0.1",
          port: httpPort,
          headers: { host: options.relayHost },
          path: "/healthz",
          signal: AbortSignal.timeout(5000),
        },
        (response) =>
          readHealthResponse(
            response,
            "Local HTTP listener did not return the relay health response.",
            resolve,
          ),
      );
      request.on("error", (error: Error) =>
        resolve(`Local HTTP listener on 127.0.0.1:${httpPort} is not ready (${error.message})`),
      );
    });
  }

  const tlsPort = options.tlsPort ?? 443;
  let ca: Buffer | undefined;
  if (options.cert) {
    try {
      ca = await NodeFSP.readFile(options.cert);
    } catch {
      return `The certificate at ${options.cert} cannot be read.`;
    }
  }
  return new Promise((resolve) => {
    const request = NodeHttps.get(
      {
        hostname: "127.0.0.1",
        port: tlsPort,
        servername: options.relayHost,
        headers: { host: options.relayHost },
        path: "/healthz",
        signal: AbortSignal.timeout(5000),
        ...(ca ? { ca, allowPartialTrustChain: true } : {}),
      },
      (response) =>
        readHealthResponse(
          response,
          "Local HTTPS listener did not return the relay health response.",
          resolve,
        ),
    );
    request.on("error", (error: Error) =>
      resolve(`Local HTTPS listener on 127.0.0.1:${tlsPort} is not ready (${error.message})`),
    );
  });
}

/** Checks that the local E2E HTTP listener answers ACME HTTP-01 with its marker header. */
export function localChallengeRouteProblem(
  relayHost: string,
  httpPort: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const request = NodeHttp.get(
      {
        hostname: "127.0.0.1",
        port: httpPort,
        path: `/.well-known/acme-challenge/p0code-${NodeCrypto.randomUUID()}`,
        headers: { host: relayHost },
        signal: AbortSignal.timeout(3000),
      },
      (response) => {
        response.resume();
        if (response.statusCode === 404 && response.headers["x-p0code-relay"] === "http-01") {
          resolve(undefined);
          return;
        }
        resolve(
          `Local HTTP port ${httpPort} answered HTTP ${response.statusCode ?? "unknown"} without the relay marker.`,
        );
      },
    );
    request.on("error", () =>
      resolve(`Local relay HTTP listener on 127.0.0.1:${httpPort} is not reachable.`),
    );
  });
}

// Use the configured trust chain for private installations. Never follow redirects.
export async function healthProblem(options: RelayDoctorOptions): Promise<string | undefined> {
  const ca = options.cert ? await NodeFSP.readFile(options.cert) : undefined;
  const tlsPort = options.publicTlsPort ?? options.tlsPort;
  const wrong = options.behindProxy
    ? `HTTPS did not return the relay health response. Point your reverse proxy host for ${options.relayHost} at the relay HTTP port.`
    : "HTTPS did not return the relay health response. Check TLS passthrough on port 443.";
  return new Promise((resolve) => {
    const request = NodeHttps.get(
      {
        hostname: options.relayHost,
        port: tlsPort,
        path: "/healthz",
        signal: AbortSignal.timeout(5000),
        ...(ca ? { ca, allowPartialTrustChain: true } : {}),
      },
      (response) => readHealthResponse(response, wrong, resolve),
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
  domain: string,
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
          `Wildcard HTTPS for *.${domain} did not reach the relay (HTTP ${response.statusCode}). Add *.${domain} to the reverse proxy host pointing at the relay.`,
        );
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ERR_TLS_CERT_ALTNAME_INVALID") {
        resolve(
          `The reverse proxy certificate does not cover *.${domain}. Attach a wildcard certificate covering ${domain} and *.${domain}.`,
        );
        return;
      }
      resolve(
        `Wildcard HTTPS for *.${domain} failed (${error.message}). Check wildcard DNS, TLS certificate, and reverse proxy host.`,
      );
    });
  });
}

function readUserCountIfPresent(statePath: string): number | undefined {
  if (!NodeFS.existsSync(statePath)) return undefined;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(statePath, { readOnly: true });
    const row = db.prepare("SELECT count(*) AS count FROM users").get() as
      | { count: number }
      | undefined;
    return row ? Number(row.count) : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export async function runRelayDoctor(options: RelayDoctorOptions): Promise<boolean> {
  const publicHttpPort = options.publicHttpPort ?? options.httpPort;
  const publicTlsPort = options.publicTlsPort ?? options.tlsPort;
  const problems: string[] = [];
  let localProblems = 0;
  let publicProblems = 0;
  const report = (ok: boolean, message: string, scope: "local" | "public" = "public"): void => {
    if (!ok) {
      problems.push(message);
      if (scope === "local") localProblems++;
      else publicProblems++;
    }
    console.log(`${ok ? "ok  " : "fail"}  ${message}`);
  };

  const hostProblem = relayHostProblem(options.relayHost);
  report(hostProblem === undefined, hostProblem ?? `Relay host ${options.relayHost}`, "local");

  if (options.publicDomain) {
    const publicDomainProblem = relayHostProblem(options.publicDomain);
    report(
      publicDomainProblem === undefined,
      publicDomainProblem ?? `Public tunnel domain ${options.publicDomain}`,
      "local",
    );
  }

  if (options.behindProxy) {
    if (!hostProblem) {
      const localHttp = await localHealthProblem({
        relayHost: options.relayHost,
        httpPort: options.httpPort,
        behindProxy: true,
      });
      report(
        localHttp === undefined,
        localHttp ?? `Local relay HTTP listener on 127.0.0.1:${options.httpPort} is healthy.`,
        "local",
      );
    }

    const dnsProblem = await relayDnsProblem(options.relayHost);
    report(dnsProblem === undefined, dnsProblem ?? `${options.relayHost} resolves.`, "public");

    const tlsReachable = await probePort(options.relayHost, publicTlsPort);
    report(
      tlsReachable === undefined,
      tlsReachable ?? `Port ${publicTlsPort} at ${options.relayHost} is reachable.`,
      "public",
    );
    if (!hostProblem && !dnsProblem) {
      const problem = await healthProblem(options);
      report(!problem, problem ?? "HTTPS reaches the relay through the reverse proxy.", "public");
    }
    if (!hostProblem) {
      const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.relayHost}`;
      if (await relayDnsProblem(wildcard)) {
        report(
          false,
          `Add wildcard DNS for *.${options.relayHost} pointing at your proxy.`,
          "public",
        );
      } else {
        const problem = await proxyWildcardProblem(
          wildcard,
          options.relayHost,
          publicTlsPort,
          options.cert,
        );
        report(
          !problem,
          problem ?? `Wildcard HTTPS for *.${options.relayHost} reaches the relay.`,
          "public",
        );
      }
    }
    if (options.publicDomain && !relayHostProblem(options.publicDomain)) {
      const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.publicDomain}`;
      if (await relayDnsProblem(wildcard)) {
        report(
          false,
          `Add wildcard DNS for *.${options.publicDomain} pointing at your proxy.`,
          "public",
        );
      } else {
        const problem = await proxyWildcardProblem(
          wildcard,
          options.publicDomain,
          publicTlsPort,
          options.cert,
        );
        report(
          !problem,
          problem ?? `Wildcard HTTPS for *.${options.publicDomain} reaches the relay.`,
          "public",
        );
      }
    }
  } else {
    if (!hostProblem) {
      const localHttp = await localChallengeRouteProblem(options.relayHost, options.httpPort);
      report(
        localHttp === undefined,
        localHttp ?? `Local relay HTTP listener on 127.0.0.1:${options.httpPort} is answering.`,
        "local",
      );
    }

    const certificate = await checkCertificate(options);
    report(certificate.ok, certificate.message, "local");

    if (certificate.ok && !hostProblem) {
      const localTls = await localHealthProblem({
        relayHost: options.relayHost,
        tlsPort: options.tlsPort,
        ...(options.cert ? { cert: options.cert } : {}),
      });
      report(
        localTls === undefined,
        localTls ?? `Local relay HTTPS listener on 127.0.0.1:${options.tlsPort} is healthy.`,
        "local",
      );
    }

    const dnsProblem = await relayDnsProblem(options.relayHost);
    report(dnsProblem === undefined, dnsProblem ?? `${options.relayHost} resolves.`, "public");

    for (const port of [publicHttpPort, publicTlsPort]) {
      const problem = await probePort(options.relayHost, port);
      report(
        problem === undefined,
        problem ?? `Port ${port} at ${options.relayHost} is reachable.`,
        "public",
      );
    }

    if (!hostProblem && !dnsProblem) {
      const route = await challengeRouteProblem(options.relayHost, publicHttpPort);
      report(!route, route ?? "HTTP-01 reaches the relay without redirection.", "public");
    }
    if (!hostProblem) {
      const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.relayHost}`;
      if (await relayDnsProblem(wildcard)) {
        report(
          false,
          `Add wildcard DNS for *.${options.relayHost} pointing at the relay.`,
          "public",
        );
      } else {
        const route = await challengeRouteProblem(wildcard, publicHttpPort);
        report(!route, route ?? "Wildcard DNS and HTTP routing reach the relay.", "public");
      }
    }
    if (options.publicDomain && !relayHostProblem(options.publicDomain)) {
      const wildcard = `probe-${NodeCrypto.randomUUID()}.${options.publicDomain}`;
      if (await relayDnsProblem(wildcard)) {
        report(
          false,
          `Add wildcard DNS for *.${options.publicDomain} pointing at the relay.`,
          "public",
        );
      } else {
        const route = await challengeRouteProblem(wildcard, publicHttpPort);
        report(
          !route,
          route ?? `Wildcard DNS and HTTP routing for *.${options.publicDomain} reach the relay.`,
          "public",
        );
      }
    }

    if (certificate.ok && !hostProblem && !dnsProblem) {
      const problem = await healthProblem(options);
      report(!problem, problem ?? "Public HTTPS reaches the relay.", "public");
    }
  }

  if (options.statePath && !options.allowSignup) {
    const users = readUserCountIfPresent(options.statePath);
    if (users === 0) {
      console.log(
        'info  No relay accounts yet. Run "p0relay user add admin" (or use "p0relay enroll" for one-time tokens).',
      );
    }
  }

  if (problems.length > 0) {
    if (localProblems === 0 && publicProblems > 0) {
      console.log(
        `\nLocal relay is healthy, but public checks failed. If your router lacks NAT loopback, test https://${options.relayHost}/healthz from mobile data or another network.`,
      );
    } else {
      console.log(
        "\nCheck failed items from outside your LAN too. A router without NAT loopback may block local checks.",
      );
    }
    return false;
  }
  console.log(
    options.behindProxy
      ? "\nDNS, wildcard TLS, and reverse proxy routing look ready."
      : "\nDNS, ports and certificate look ready.",
  );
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
