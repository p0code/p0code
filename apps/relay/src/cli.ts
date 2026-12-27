#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodePath from "node:path";
import { MIN_PASSWORD_LENGTH, RelayState } from "./state.ts";
import { RelayServer } from "./server.ts";
import { localHealthProblem, runRelayDoctor } from "./doctor.ts";
import {
  describeRelayCertificateError,
  dnsRetryDelay,
  normalizeRelayHost,
  parseDeployOrigins,
  relayDnsProblem,
  relayHostProblem,
} from "./startup.ts";
import {
  COMPOSE_PATHS,
  ComposeRelayUpdater,
  INSTALLED_PATHS,
  installedRelease,
  RelayUpdater,
} from "./updater.ts";
import { defaultConnectUser, generatePassword, relaySetupLink } from "./setupLink.ts";
import { AcmeCertificateManager, HttpChallengeStore } from "@t3tools/relay-tunnel/certificates";

const USAGE = `Usage: p0relay <command> [options]

Commands:
  serve                        Run the relay server
  healthcheck                  Verify the local listener (for Docker healthchecks)
  doctor                       Check local health, DNS, routing, and HTTPS
  user add|passwd|list|rm      Manage password accounts
  connect [--user <name>]      Print a one-time setup link to paste into p0code (valid 1 hour)
  admin                        Print a one-time operator code for /portal/operator (valid 5 minutes)
  enroll                       Mint a one-time enrollment token (valid 1 hour)
  ls                           List enrolled environments as JSON
  revoke <slug>                Revoke an environment and reserve its slug for its key
  release <slug>               Release a revoked slug reservation
  block|unblock <name-label>   Block or unblock a public tunnel name label
  blocked                      List blocked public tunnel labels as JSON

Options:
  -h, --help                   Show this help
  --host <hostname>            Relay hostname (env: RELAY_HOST)
  --state <path>               SQLite state file (env: RELAY_STATE)
  --cert-dir <path>            ACME certificate directory (env: RELAY_CERT_DIR)
  --cert <path>, --key <path>  BYO PEM certificate and key (env: RELAY_CERT, RELAY_KEY)
  --email <email>              ACME contact email (env: RELAY_ACME_EMAIL)
  --directory-url <url>        ACME directory URL (env: RELAY_ACME_DIRECTORY_URL)
  --bind-host <addr>           Bind address (default: 0.0.0.0, env: RELAY_BIND_HOST)
  --http-port <port>           HTTP listener port (default: 80, env: RELAY_HTTP_PORT)
  --tls-port <port>            TLS listener port (default: 443, env: RELAY_TLS_PORT)
  --max-streams <n>            Max mux streams per tunnel (default: 128)
  --idle-timeout-ms <ms>       Stream idle timeout (default: 120000)
  --public-hosts               Enable <name>-<slug> public tunnel hostnames
  --public-domain <hostname>   Separate domain for public tunnel hostnames
  --allow-signup               Allow public account registration
  --behind-proxy               Run behind a TLS-terminating HTTP reverse proxy (env: RELAY_BEHIND_PROXY=1)
  --trusted-proxies <list>     Comma-separated reverse proxy IPs/CIDRs for X-Forwarded-For
  --proxy-protocol-from <list> Comma-separated router IPs/CIDRs sending PROXY protocol v2`;

function parsePort(value: string | undefined, fallback: number, max: number): number {
  const result = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(result) || result < 1 || result > max)
    throw new Error("Invalid numeric option");
  return result;
}

function parseBoolEnv(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

/** Hidden TTY password entry, with backspace and Ctrl-C; automation uses P0_RELAY_USER_PASSWORD. */
function readPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode)
    throw new Error("Password prompts need a TTY; set P0_RELAY_USER_PASSWORD for automation");
  return new Promise((resolve, reject) => {
    process.stdin.setEncoding("utf8");
    process.stdin.setRawMode(true);
    let value = "";
    const finish = (error?: Error): void => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === "\u0003" || character === "\u0004") {
          finish(new Error("Cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else value += character;
      }
    };
    process.stdin.on("data", onData);
    process.stdout.write(prompt);
    process.stdin.resume();
  });
}

async function passwordFor(username: string) {
  const fromEnv = process.env.P0_RELAY_USER_PASSWORD;
  if (fromEnv !== undefined) return { password: fromEnv, generated: false };
  for (;;) {
    const first = await readPassword(`Password for ${username} (Enter to generate one): `);
    if (first === "") {
      if (!process.stdout.isTTY) throw new Error("Generating a password requires a terminal");
      return { password: generatePassword(), generated: true };
    }
    if (first.length < MIN_PASSWORD_LENGTH) {
      console.error(
        `Password must be at least ${MIN_PASSWORD_LENGTH} characters. Please try again.`,
      );
      continue;
    }
    const second = await readPassword("Confirm password: ");
    if (first === second) return { password: first, generated: false };
    console.error("Passwords do not match. Please try again.");
  }
}

async function main(): Promise<void> {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      host: { type: "string" },
      "tls-port": { type: "string" },
      "http-port": { type: "string" },
      state: { type: "string" },
      "cert-dir": { type: "string" },
      cert: { type: "string" },
      key: { type: "string" },
      email: { type: "string" },
      "directory-url": { type: "string" },
      "bind-host": { type: "string" },
      "max-streams": { type: "string" },
      "idle-timeout-ms": { type: "string" },
      "public-hosts": { type: "boolean" },
      "public-domain": { type: "string" },
      "allow-signup": { type: "boolean" },
      "proxy-protocol-from": { type: "string" },
      "behind-proxy": { type: "boolean" },
      "trusted-proxies": { type: "string" },
      user: { type: "string" },
    },
  });

  const command = positionals[0];
  if (values.help || command === "help" || !command) {
    console.log(USAGE);
    if (!values.help && command !== "help") process.exitCode = 1;
    return;
  }

  const statePath = NodePath.resolve(
    values.state ?? process.env.RELAY_STATE ?? "./relay-data/state.sqlite",
  );
  const openState = (): RelayState => new RelayState(statePath);

  if (command === "healthcheck") {
    const configuredHost = values.host ?? process.env.RELAY_HOST;
    if (!configuredHost) throw new Error("RELAY_HOST or --host is required");
    const relayHost = normalizeRelayHost(configuredHost);
    const cert = (values.cert ?? process.env.RELAY_CERT)?.trim() || undefined;
    const behindProxy = values["behind-proxy"] ?? parseBoolEnv(process.env.RELAY_BEHIND_PROXY);
    const httpPort = parsePort(values["http-port"] ?? process.env.RELAY_HTTP_PORT, 80, 65535);
    const tlsPort = parsePort(values["tls-port"] ?? process.env.RELAY_TLS_PORT, 443, 65535);
    const problem = await localHealthProblem({
      relayHost,
      httpPort,
      tlsPort,
      ...(behindProxy ? { behindProxy: true } : {}),
      ...(cert ? { cert } : {}),
    });
    if (problem) {
      console.error(problem);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "doctor") {
    const configuredHost = values.host ?? process.env.RELAY_HOST;
    if (!configuredHost) throw new Error("RELAY_HOST or --host is required");
    const relayHost = normalizeRelayHost(configuredHost);
    const cert = (values.cert ?? process.env.RELAY_CERT)?.trim() || undefined;
    const behindProxy = values["behind-proxy"] ?? parseBoolEnv(process.env.RELAY_BEHIND_PROXY);
    const publicHosts = values["public-hosts"] ?? parseBoolEnv(process.env.RELAY_PUBLIC_HOSTS);
    const rawPublicDomain = values["public-domain"] ?? process.env.RELAY_PUBLIC_DOMAIN;
    const publicDomain =
      publicHosts && rawPublicDomain?.trim() ? normalizeRelayHost(rawPublicDomain) : undefined;
    const allowSignup = values["allow-signup"] ?? parseBoolEnv(process.env.RELAY_ALLOW_SIGNUP);
    const httpPort = parsePort(values["http-port"] ?? process.env.RELAY_HTTP_PORT, 80, 65535);
    const tlsPort = parsePort(values["tls-port"] ?? process.env.RELAY_TLS_PORT, 443, 65535);
    const ok = await runRelayDoctor({
      relayHost,
      certDir: NodePath.resolve(
        values["cert-dir"] ?? process.env.RELAY_CERT_DIR ?? "./relay-data/certs",
      ),
      httpPort,
      tlsPort,
      publicHttpPort: values["http-port"] ? httpPort : 80,
      publicTlsPort: values["tls-port"] ? tlsPort : 443,
      statePath,
      allowSignup,
      ...(publicDomain ? { publicDomain } : {}),
      ...(cert ? { cert } : {}),
      ...(behindProxy ? { behindProxy: true } : {}),
    });
    if (!ok) process.exitCode = 1;
    return;
  }

  if (command === "connect") {
    if (positionals.length !== 1) throw new Error("Usage: p0relay connect [--user <name>]");
    const configuredHost = values.host ?? process.env.RELAY_HOST;
    if (!configuredHost) throw new Error("RELAY_HOST or --host is required");
    const relayHost = normalizeRelayHost(configuredHost);
    const hostProblem = relayHostProblem(relayHost);
    if (hostProblem) throw new Error(hostProblem);
    const state = openState();
    try {
      const owner = values.user ?? defaultConnectUser(state.listUsers());
      console.log(relaySetupLink(relayHost, state.issueToken(undefined, owner)));
      console.error(
        `Paste this link into p0code: Settings → Sharing & access → Self-hosted relay. ` +
          `It works once, expires in 1 hour, ` +
          (owner
            ? `and links the machine to the "${owner}" account.`
            : `and links without an account, so machines will not find each other.`) +
          ` Treat it like a password.`,
      );
    } finally {
      state.close();
    }
    return;
  }

  if (command === "admin") {
    if (positionals.length !== 1 || values.user) throw new Error("Usage: p0relay admin");
    const state = openState();
    try {
      console.log(state.issueOperatorCode());
      console.error(
        "Enter this private code at /portal/operator on your relay’s HTTPS address. It works once within 5 minutes and grants control of all relay enrollments.",
      );
    } finally {
      state.close();
    }
    return;
  }

  if (command === "enroll") {
    const state = openState();
    try {
      console.log(state.issueToken());
    } finally {
      state.close();
    }
    return;
  }

  if (command === "ls") {
    const state = openState();
    try {
      console.log(JSON.stringify(state.list(), null, 2));
    } finally {
      state.close();
    }
    return;
  }

  if (command === "revoke") {
    const slug = positionals[1];
    if (!slug) throw new Error("Usage: p0relay revoke <slug>");
    const state = openState();
    try {
      console.log(
        state.revoke(slug)
          ? `Revoked ${slug}. Only the same environment key can use this slug again; run "release ${slug}" to free it.`
          : `Unknown environment: ${slug}`,
      );
    } finally {
      state.close();
    }
    return;
  }

  if (command === "release") {
    const slug = positionals[1];
    if (!slug) throw new Error("Usage: p0relay release <slug>");
    const state = openState();
    try {
      console.log(state.release(slug) ? `Released ${slug}` : `Not a revoked slug: ${slug}`);
    } finally {
      state.close();
    }
    return;
  }

  if (command === "block" || command === "unblock") {
    const label = positionals[1];
    if (!label) throw new Error(`Usage: p0relay ${command} <name-label>`);
    const state = openState();
    try {
      if (command === "block")
        console.log(state.block(label) ? `Blocked ${label}` : `Already blocked: ${label}`);
      else console.log(state.unblock(label) ? `Unblocked ${label}` : `Not blocked: ${label}`);
    } finally {
      state.close();
    }
    return;
  }

  if (command === "blocked") {
    const state = openState();
    try {
      console.log(JSON.stringify(state.blockedLabels(), null, 2));
    } finally {
      state.close();
    }
    return;
  }

  if (command === "user") {
    const action = positionals[1];
    const username = positionals[2];
    const state = openState();
    try {
      if (action === "list") {
        console.log(JSON.stringify(state.listUsers(), null, 2));
      } else if (action === "add" || action === "passwd") {
        if (!username) throw new Error(`Usage: p0relay user ${action} <username>`);
        const { password, generated } = await passwordFor(username);
        if (action === "add") {
          const user = await state.addUser(username, password);
          console.log(`Added ${user.username}`);
        } else {
          if (!(await state.setPassword(username, password)))
            throw new Error(`Unknown user: ${username}`);
          console.log(`Password updated for ${username.toLowerCase()}`);
        }
        if (generated) {
          console.log(
            `Generated password for ${username}: ${password}\nSave it in a password manager. To link a machine, run "p0relay connect".`,
          );
        }
      } else if (action === "rm") {
        if (!username) throw new Error("Usage: p0relay user rm <username>");
        const result = state.removeUser(username);
        if (!result.removed) console.log(`Unknown user: ${username}`);
        else if (result.revoked.length)
          console.log(`Removed ${username} and revoked ${result.revoked.join(", ")}`);
        else console.log(`Removed ${username}`);
      } else {
        throw new Error("Usage: p0relay user add|passwd|list|rm [username]");
      }
    } finally {
      state.close();
    }
    return;
  }

  if (command === "serve") {
    const configuredHost = values.host ?? process.env.RELAY_HOST;
    if (!configuredHost) throw new Error("RELAY_HOST or --host is required");
    const relayHost = normalizeRelayHost(configuredHost);
    const hostProblem = relayHostProblem(relayHost);
    if (hostProblem) throw new Error(hostProblem);

    const cert = (values.cert ?? process.env.RELAY_CERT)?.trim() || undefined;
    const key = (values.key ?? process.env.RELAY_KEY)?.trim() || undefined;
    if (Boolean(cert) !== Boolean(key)) throw new Error("Both cert and key are required");

    const email = (values.email ?? process.env.RELAY_ACME_EMAIL)?.trim() || undefined;
    const directoryUrl =
      (values["directory-url"] ?? process.env.RELAY_ACME_DIRECTORY_URL)?.trim() || undefined;
    const publicHosts = values["public-hosts"] ?? parseBoolEnv(process.env.RELAY_PUBLIC_HOSTS);
    const rawPublicDomain = values["public-domain"] ?? process.env.RELAY_PUBLIC_DOMAIN;
    const publicDomain = rawPublicDomain?.trim() ? normalizeRelayHost(rawPublicDomain) : undefined;
    const allowSignup = values["allow-signup"] ?? parseBoolEnv(process.env.RELAY_ALLOW_SIGNUP);
    const behindProxy = values["behind-proxy"] ?? parseBoolEnv(process.env.RELAY_BEHIND_PROXY);
    const trustedProxies = (values["trusted-proxies"] ?? process.env.RELAY_TRUSTED_PROXIES ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const bindHost = (values["bind-host"] ?? process.env.RELAY_BIND_HOST)?.trim() || "0.0.0.0";
    const tlsPort = parsePort(values["tls-port"] ?? process.env.RELAY_TLS_PORT, 443, 65535);
    const httpPort = parsePort(values["http-port"] ?? process.env.RELAY_HTTP_PORT, 80, 65535);

    let served = false;
    const serving = (): void => {
      if (served) return;
      served = true;
      console.log(
        `hhh-relay serving ${relayHost}` +
          (behindProxy ? " (behind reverse proxy)" : "") +
          (publicHosts ? `, public hosts under ${publicDomain ?? relayHost}` : ""),
      );
    };

    const appDir = NodePath.resolve(import.meta.dirname, "../../..");
    // The systemd updater only looks after the installer's own folders.
    const managed =
      appDir === INSTALLED_PATHS.appDir && NodePath.dirname(statePath) === INSTALLED_PATHS.dataDir;
    const updater =
      appDir === COMPOSE_PATHS.appDir
        ? new ComposeRelayUpdater(installedRelease(appDir))
        : new RelayUpdater(
            installedRelease(appDir),
            INSTALLED_PATHS,
            managed ? undefined : async () => false,
          );
    await updater.refresh();
    const state = openState();
    const challenges = behindProxy ? undefined : new HttpChallengeStore();
    const certificates = behindProxy
      ? undefined
      : new AcmeCertificateManager({
          challenges: challenges!,
          directory: NodePath.resolve(
            values["cert-dir"] ?? process.env.RELAY_CERT_DIR ?? "./relay-data/certs",
          ),
          ...(cert && key ? { byo: { cert, key } } : {}),
          ...(email ? { email } : {}),
          ...(directoryUrl ? { directoryUrl } : {}),
          onError: (error, retryAt) =>
            console.error(`[relay] ${describeRelayCertificateError(error, relayHost, retryAt)}`),
          onSuccess: () => serving(),
        });

    let relay: RelayServer;
    try {
      relay = new RelayServer({
        relayHost,
        state,
        updater,
        deployOrigins: parseDeployOrigins(process.env.RELAY_DEPLOY_SERVERS),
        publicHosts,
        ...(publicDomain ? { publicDomain } : {}),
        allowSignup,
        behindProxy,
        ...(trustedProxies.length ? { trustedProxies } : {}),
        proxyProtocolFrom: (
          values["proxy-protocol-from"] ??
          process.env.RELAY_PROXY_PROTOCOL_FROM ??
          ""
        )
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
        ...(challenges ? { challenges } : {}),
        ...(certificates
          ? { getSecureContext: (hostname: string) => certificates.getSecureContext(hostname) }
          : {}),
        bindHost,
        tlsPort,
        httpPort,
        maxStreams: parsePort(values["max-streams"] ?? process.env.RELAY_MAX_STREAMS, 128, 65535),
        idleTimeoutMs: parsePort(
          values["idle-timeout-ms"] ?? process.env.RELAY_IDLE_TIMEOUT_MS,
          120_000,
          2_147_483_647,
        ),
      });
    } catch (error) {
      certificates?.close();
      state.close();
      throw error;
    }

    let ports: { tlsPort: number; httpPort: number };
    try {
      ports = await relay.start();
    } catch (error) {
      certificates?.close();
      state.close();
      throw error;
    }

    console.log(
      behindProxy
        ? `[relay] listening on ${bindHost}:${ports.httpPort} (HTTP behind reverse proxy) for ${relayHost}`
        : `[relay] listening on ${bindHost}:${ports.httpPort} (HTTP) and ${bindHost}:${ports.tlsPort} (TLS) for ${relayHost}`,
    );

    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    let closing = false;
    const shutdown = async (): Promise<void> => {
      if (closing) return;
      closing = true;
      clearTimeout(dnsTimer);
      certificates?.close();
      await relay.close();
      state.close();
    };
    process.once("SIGINT", () => {
      void shutdown();
    });
    process.once("SIGTERM", () => {
      void shutdown();
    });

    if (behindProxy) {
      serving();
    } else if (cert && key) {
      // A private CA certificate is a fixed file, so a bad path is fatal instead of retried.
      await certificates!.getSecureContext(relayHost).catch(async (error: unknown) => {
        await shutdown();
        throw error;
      });
    } else {
      let dnsAttempt = 0;
      const acquireCertificate = async (forceRetry = false): Promise<void> => {
        if (closing) return;
        clearTimeout(dnsTimer);
        dnsTimer = undefined;
        const dnsProblem = await relayDnsProblem(relayHost);
        if (dnsProblem) {
          const delay = dnsRetryDelay(dnsAttempt++);
          console.error(
            `[relay] ${dnsProblem} Retrying at ${new Date(Date.now() + delay).toISOString()}.`,
          );
          if (!closing) {
            dnsTimer = setTimeout(() => void acquireCertificate(), delay);
            dnsTimer.unref();
          }
          return;
        }
        dnsAttempt = 0;
        try {
          if (forceRetry) await certificates!.retryNow(relayHost);
          else await certificates!.getSecureContext(relayHost);
        } catch {
          // onError logged the reason and scheduled the next attempt with backoff.
        }
      };
      process.on("SIGHUP", () => {
        console.log(`[relay] Received SIGHUP; checking DNS and certificate for ${relayHost}.`);
        dnsAttempt = 0;
        void acquireCertificate(true);
      });
      await acquireCertificate();
    }
    return;
  }

  throw new Error(`Unknown command: ${command}. Run "p0relay --help" for usage.`);
}

main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
