// Node-native relay adapter has no Effect runtime; timers and clocks follow socket/token lifetimes.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalConsole:off extendsNativeError:off
import * as NodeNet from "node:net";
import * as NodeHttp from "node:http";
import * as NodeTls from "node:tls";
import {
  machinesPage,
  workspacePage,
  operatorPage,
  operatorSignInPage,
  portalHeaders,
  signInPage,
  updateCodePage,
} from "./portalPage.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { FrameType } from "@t3tools/relay-tunnel/codec";
import { HandshakeChallenge } from "@t3tools/relay-tunnel/auth";
import {
  negotiateWindow,
  parseHostLabel,
  StreamMultiplexer,
  websocketBytes,
  type HostLabel,
  type MuxStream,
  type StreamLabel,
} from "@t3tools/relay-tunnel/mux";
import { readClientHello } from "@t3tools/relay-tunnel/sni";
import { HttpChallengeStore } from "@t3tools/relay-tunnel/certificates";
import { isAppNavigation, offlineResponse } from "./offlinePage.ts";
import { isRouter, readProxyHeader, routerAddresses } from "./proxyProtocol.ts";
import {
  type EnrolledEnvironment,
  InvalidCredentialsError,
  LinkConflictError,
  PORTAL_SESSION_SECONDS,
  RelayBusyError,
  RelayState,
  UserExistsError,
} from "./state.ts";
import { RelayUpdateRefusedError, type RelayUpdater } from "./updater.ts";

export interface RelayServerOptions {
  relayHost: string;
  state: RelayState;
  getSecureContext?: (hostname: string) => Promise<NodeTls.SecureContext>;
  challenges?: HttpChallengeStore;
  bindHost?: string;
  tlsPort?: number;
  httpPort?: number;
  maxStreams?: number;
  idleTimeoutMs?: number;
  /** Idle timeout for visitor streams (port/name labels) the environment has not answered yet. */
  visitorIdleTimeoutMs?: number;
  /** Route `<name>-<slug>` public tunnel hostnames. Off by default: they are refused at SNI. */
  publicHosts?: boolean;
  /** Separate domain for `<name>-<slug>` hostnames instead of the relay host. Needs publicHosts. */
  publicDomain?: string;
  deployOrigins?: readonly string[];
  /** Per visitor IP, for every label except an environment's own `<slug>`. */
  visitorLimits?: Partial<VisitorLimits>;
  /** Allow POST /_hhh/auth/register so anyone can create an account. Off by default. */
  allowSignup?: boolean;
  /**
   * Addresses or CIDR ranges of routers that send a PROXY protocol v2 header. Their connections
   * must carry one; everyone else is read as a direct client. Empty by default.
   */
  proxyProtocolFrom?: readonly string[];
  /**
   * Accept plain HTTP/WebSocket traffic behind an external TLS-terminating reverse proxy
   * (such as Nginx Proxy Manager, Caddy, or Traefik). Only the HTTP listener runs; the proxy
   * terminates TLS for the relay host and its wildcard subdomains.
   */
  behindProxy?: boolean;
  /**
   * Addresses or CIDR ranges of trusted reverse proxies whose X-Forwarded-For headers may be
   * used as the client address in behind-proxy mode. By default use the direct peer.
   */
  trustedProxies?: readonly string[];
  /** The installed release and, where the operator set it up, updates requested from p0code. */
  updater?: Pick<RelayUpdater, "version" | "canUpdate" | "refresh" | "status" | "request">;
  /** Total lifetime of one request on the relay's own host. Tunnel upgrades are exempt. */
  controlTimeoutMs?: number;
}
export interface VisitorLimits {
  /** New connections a visitor IP may open at once. */
  burst: number;
  /** New connections per second the burst refills at. */
  perSecond: number;
  /** Open connections per visitor IP. */
  concurrent: number;
}
const DEFAULT_VISITOR_LIMITS: VisitorLimits = { burst: 100, perSecond: 20, concurrent: 64 };
/** Mux streams kept free for the owner's own `<slug>` clients when visitors are busy. */
const OWNER_RESERVED_STREAMS = 16;
/** Applies until the environment first answers; slow apps and quiet sockets get idleTimeoutMs. */
const VISITOR_IDLE_TIMEOUT_MS = 15_000;
const KEEPALIVE_DELAY_MS = 15_000;
const CONTROL_TIMEOUT_MS = 15_000;
/** Open requests to the relay's own host per source, tunnels excluded. */
const CONTROL_CONCURRENT = 256;
/** Tunnel upgrades per source, valid or not. High enough for a site reconnecting at once. */
const UPGRADE_BURST = 120;
const UPGRADE_REFILL_MS = 500;
const TOKEN_PURGE_MS = 60_000;
/** Source-address buckets kept before the least recently used one is evicted. */
const BUCKET_LIMIT = 10_000;
const HOSTNAME = /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/;
/** Auth attempts are capped harder than enrollment: five a minute per source IP. */
const AUTH_BURST = 5;
const AUTH_REFILL_MS = 12_000;
/** JSON bodies on the auth endpoints are tiny: username, password, key and optional slug. */
const AUTH_BODY_LIMIT = 8192;
class BodyTooLarge extends Error {}

/** Eight 16-bit groups of an IPv6 address, or undefined when it is not one. */
function ipv6Words(address: string): number[] | undefined {
  const value = address.split("%")[0] ?? "";
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const parts = (part: string): string[] => (part ? part.split(":") : []);
  const left = parts(halves[0] ?? "");
  const right = parts(halves[1] ?? "");
  // A trailing dotted IPv4 tail is the last two groups.
  const dotted = right.at(-1)?.includes(".")
    ? right
    : left.at(-1)?.includes(".")
      ? left
      : undefined;
  if (dotted) {
    const last = dotted[dotted.length - 1];
    if (last === undefined || !NodeNet.isIPv4(last)) return undefined;
    const octets = last.split(".").map(Number);
    dotted.splice(
      dotted.length - 1,
      1,
      ((octets[0]! << 8) | octets[1]!).toString(16),
      ((octets[2]! << 8) | octets[3]!).toString(16),
    );
  }
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return undefined;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  const words = groups.map((group) =>
    /^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN,
  );
  return words.length === 8 && words.every((word) => Number.isInteger(word)) ? words : undefined;
}

/**
 * Bucket key for a source address: IPv6 clients are keyed by /64, so rotating the low bits buys no
 * extra budget. IPv4-mapped peers (`::ffff:a.b.c.d`) keep their IPv4 key.
 */
export function sourceKey(address: string | undefined): string {
  if (!address) return "unknown";
  if (!NodeNet.isIPv6(address)) return address;
  const words = ipv6Words(address);
  if (!words) return address;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const [high, low] = [words[6]!, words[7]!];
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return `${words
    .slice(0, 4)
    .map((word) => word.toString(16))
    .join(":")}::/64`;
}

/** Port and public-name labels are visitors; the bare `<slug>` carries the owner's own clients. */
function isVisitorLabel(metadata: StreamLabel): boolean {
  return metadata.port !== undefined || metadata.name !== undefined;
}
function normalizeHostHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const trimmed = header.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  return trimmed || undefined;
}

/** Extracts the real client IP from reverse-proxy headers without trusting spoofed left entries. */
function forwardedClientAddress(
  headerLines: readonly string[],
  peerAddress: string | undefined,
  trustedProxies: NodeNet.BlockList,
): string | undefined {
  if (!isRouter(trustedProxies, peerAddress)) return undefined;
  const xff: string[] = [];
  let realIp: string | undefined;
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "x-forwarded-for") {
      for (const entry of value.split(",")) {
        const ip = entry.trim();
        if (NodeNet.isIP(ip)) xff.push(ip);
      }
    } else if (name === "x-real-ip" && NodeNet.isIP(value)) {
      realIp = value;
    }
  }
  if (xff.length > 0) {
    for (let index = xff.length - 1; index >= 0; index--) {
      if (!isRouter(trustedProxies, xff[index])) return xff[index];
    }
    return xff[0];
  }
  return realIp;
}

/**
 * Prevents reverse proxies from reusing one backend TCP socket across different Host headers on
 * non-upgrade HTTP requests, while preserving WebSocket Upgrade handshakes intact.
 */
function rewriteProxiedHttpHead(
  bytes: Buffer,
  headerEnd: number,
): { readonly bytes: Buffer; readonly upgrade: boolean } {
  const lines = bytes.subarray(0, headerEnd).toString("latin1").split("\r\n");
  const requestLine = lines.shift() ?? "";
  let hasUpgrade = false;
  let hasConnectionUpgrade = false;
  let hasForwardedProto = false;
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "upgrade" && value.length > 0) hasUpgrade = true;
    else if (
      name === "connection" &&
      value
        .split(",")
        .map((token) => token.trim().toLowerCase())
        .includes("upgrade")
    )
      hasConnectionUpgrade = true;
    else if (name === "x-forwarded-proto") hasForwardedProto = true;
  }
  const isUpgrade = hasUpgrade && hasConnectionUpgrade;
  if (isUpgrade && hasForwardedProto) return { bytes, upgrade: true };
  const rewritten = isUpgrade
    ? [...lines]
    : lines.filter((line) => {
        const colon = line.indexOf(":");
        if (colon <= 0) return true;
        const name = line.slice(0, colon).trim().toLowerCase();
        return name !== "connection" && name !== "keep-alive";
      });
  if (!isUpgrade) rewritten.push("Connection: close");
  if (!hasForwardedProto) rewritten.push("X-Forwarded-Proto: https");
  const head = Buffer.from(`${requestLine}\r\n${rewritten.join("\r\n")}\r\n\r\n`, "latin1");
  return {
    bytes: Buffer.concat([head, bytes.subarray(headerEnd + 4)]),
    upgrade: isUpgrade,
  };
}

const REPLY_HEAD_LIMIT = 64 * 1024;
const HEADER_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[^\r\n\0]*$/;

/**
 * Relays an environment's reply with `Connection: close` on it. The environment may ignore the
 * same header on the request, and the reverse proxy would then send the next request on this
 * connection, whichever machine it is for, down this environment's tunnel. A head the proxy might
 * read differently ends the connection instead.
 */
function pipeSingleReply(
  stream: MuxStream,
  socket: NodeNet.Socket,
  upgrade: boolean,
  options: { readonly end: boolean },
): void {
  let remaining = REPLY_HEAD_LIMIT;
  let bytes = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    bytes = Buffer.concat([bytes, chunk]);
    for (;;) {
      const end = bytes.indexOf("\r\n\r\n");
      if ((end < 0 ? bytes.length : end + 4) > remaining) {
        stream.destroy();
        return;
      }
      if (end < 0) return;
      const lines = bytes.subarray(0, end).toString("latin1").split("\r\n");
      const statusLine = lines.shift() ?? "";
      const status = Number(/^HTTP\/1\.[01] (\d{3})(?: [^\r\n\0]*)?$/.exec(statusLine)?.[1]);
      const switching = status === 101;
      if (
        !(status >= 100) ||
        (switching && !upgrade) ||
        !lines.every((line) => HEADER_LINE.test(line))
      ) {
        stream.destroy();
        return;
      }
      const rest = bytes.subarray(end + 4);
      if (status < 200 && !switching) {
        remaining -= end + 4;
        socket.write(bytes.subarray(0, end + 4));
        bytes = rest;
        continue;
      }
      stream.off("data", onData);
      stream.pause();
      if (switching) {
        socket.write(bytes.subarray(0, end + 4));
      } else {
        const kept = lines.filter(
          (line) => !/^(?:connection|keep-alive|proxy-connection):/i.test(line),
        );
        socket.write(
          `${[statusLine, ...kept, "Connection: close"].join("\r\n")}\r\n\r\n`,
          "latin1",
        );
      }
      if (rest.length > 0) stream.unshift(rest);
      stream.pipe(socket, options);
      return;
    }
  };
  stream.on("data", onData);
}
interface Tunnel {
  environment: EnrolledEnvironment;
  acceptsAccountPair: boolean;
  /** Last snapshot sent, only present for tunnels that negotiated live discovery. */
  peerSnapshot?: string;
  ws: WebSocket;
  mux: StreamMultiplexer;
  publicKey: string;
}
export class RelayServer {
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly sockets = new Set<NodeNet.Socket>();
  private readonly webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
    autoPong: false,
  });
  private readonly control = NodeHttp.createServer((request, response) => {
    // One request per connection, so the connection deadline never cuts a later request short.
    response.shouldKeepAlive = false;
    void this.handleControl(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  private readonly tls = NodeTls.createServer(
    {
      minVersion: "TLSv1.2",
      handshakeTimeout: 30_000,
      ALPNProtocols: ["http/1.1"],
      SNICallback: (hostname, callback) => {
        if (hostname !== this.options.relayHost) {
          callback(new Error("Unknown hostname"));
          return;
        }

        if (!this.options.getSecureContext) {
          callback(new Error("TLS context unavailable"));
          return;
        }
        void this.options.getSecureContext(hostname).then(
          (context) => callback(null, context),
          (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
        );
      },
    },
    (socket) => {
      this.acceptControl(socket);
    },
  );
  private readonly httpsListener = NodeNet.createServer(
    { allowHalfOpen: true, noDelay: true },
    (socket) => {
      this.track(socket);
      void this.identify(socket)
        .then(() => this.routeTls(socket))
        .catch(() => socket.destroy());
    },
  );
  private readonly httpListener = NodeNet.createServer(
    { allowHalfOpen: true, noDelay: true },
    (socket) => {
      this.track(socket);
      void this.identify(socket)
        .then(() => this.routeHttp(socket))
        .catch(() => socket.destroy());
    },
  );
  private readonly routers: NodeNet.BlockList;
  private readonly trustedProxies: NodeNet.BlockList;
  private readonly clientAddresses = new WeakMap<object, string>();
  /** TLSSocket does not expose the socket it wraps, but both report the same remote port. */
  private readonly routedPeers = new Map<string, string>();
  private async identify(socket: NodeNet.Socket): Promise<void> {
    if (!isRouter(this.routers, socket.remoteAddress)) return;
    const peer = `${socket.remoteAddress} ${socket.remotePort}`;
    const address = await readProxyHeader(socket);
    if (address === null || socket.destroyed) return;
    this.clientAddresses.set(socket, address);
    this.routedPeers.set(peer, address);
    socket.once("close", () => this.routedPeers.delete(peer));
  }
  private clientAddress(socket: NodeNet.Socket): string | undefined {
    return this.clientAddresses.get(socket) ?? socket.remoteAddress;
  }
  private readonly controlRelease = new WeakMap<object, () => void>();
  /**
   * Node arms `headersTimeout` and `requestTimeout` only for a server that listens, and this one
   * is handed its sockets, so each connection carries its own deadline.
   */
  private acceptControl(socket: NodeNet.Socket): void {
    const routed = this.routedPeers.get(`${socket.remoteAddress} ${socket.remotePort}`);
    if (!this.clientAddresses.has(socket) && routed !== undefined)
      this.clientAddresses.set(socket, routed);
    const key = `control ${sourceKey(this.clientAddress(socket))}`;
    const drop = this.hold(key, CONTROL_CONCURRENT);
    if (!drop) {
      socket.destroy();
      return;
    }
    const deadline = setTimeout(
      () => socket.destroy(),
      this.options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS,
    );
    const release = (): void => {
      clearTimeout(deadline);
      drop();
    };
    this.controlRelease.set(socket, release);
    socket.once("close", release);
    this.control.emit("connection", socket);
  }
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  /**
   * Stores a bucket and keeps the map bounded. Re-insertion keeps Map order least-recently-used
   * first, so a first-seen address evicts the oldest bucket instead of being refused.
   */
  private rememberBucket(
    map: Map<string, { tokens: number; at: number }>,
    key: string,
    bucket: { tokens: number; at: number },
  ): void {
    map.delete(key);
    map.set(key, bucket);
    while (map.size > BUCKET_LIMIT) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }
  private attemptsLeft(key: string): number {
    const now = Date.now();
    const prior = this.buckets.get(key) ?? { tokens: 10, at: now };
    return Math.min(10, prior.tokens + (now - prior.at) / 6000);
  }
  private allowAttempt(address: string | undefined): boolean {
    const key = sourceKey(address);
    const tokens = this.attemptsLeft(key);
    this.rememberBucket(this.buckets, key, { tokens: Math.max(0, tokens - 1), at: Date.now() });
    return tokens >= 1;
  }
  private readonly upgradeBuckets = new Map<string, { tokens: number; at: number }>();
  /** Bounds handshakes per source; only failed authentication spends the attempt bucket. */
  private allowUpgrade(address: string | undefined): boolean {
    const key = sourceKey(address);
    const now = Date.now();
    const prior = this.upgradeBuckets.get(key) ?? { tokens: UPGRADE_BURST, at: now };
    const tokens = Math.min(UPGRADE_BURST, prior.tokens + (now - prior.at) / UPGRADE_REFILL_MS);
    this.rememberBucket(this.upgradeBuckets, key, { tokens: Math.max(0, tokens - 1), at: now });
    return tokens >= 1 && this.attemptsLeft(key) >= 1;
  }
  private readonly visitorBuckets = new Map<string, { tokens: number; at: number }>();
  private readonly authBuckets = new Map<string, { tokens: number; at: number }>();
  private allowAuthAttempt(address: string | undefined): boolean {
    const key = sourceKey(address);
    const now = Date.now();
    const prior = this.authBuckets.get(key) ?? { tokens: AUTH_BURST, at: now };
    const tokens = Math.min(AUTH_BURST, prior.tokens + (now - prior.at) / AUTH_REFILL_MS);
    this.rememberBucket(this.authBuckets, key, { tokens: Math.max(0, tokens - 1), at: now });
    return tokens >= 1;
  }
  private readonly openConnections = new Map<string, number>();
  /** Counts one connection against `key`; returns its idempotent release, or undefined at `limit`. */
  private hold(key: string, limit: number): (() => void) | undefined {
    const open = this.openConnections.get(key) ?? 0;
    if (open >= limit) return undefined;
    this.openConnections.set(key, open + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.openConnections.get(key) ?? 1) - 1;
      if (left > 0) this.openConnections.set(key, left);
      else this.openConnections.delete(key);
    };
  }
  private admitVisitor(socket: NodeNet.Socket): boolean {
    const limits = { ...DEFAULT_VISITOR_LIMITS, ...this.options.visitorLimits };
    const key = sourceKey(this.clientAddress(socket));
    if ((this.openConnections.get(key) ?? 0) >= limits.concurrent) return false;
    const now = Date.now();
    const prior = this.visitorBuckets.get(key);
    const tokens = Math.min(
      limits.burst,
      (prior?.tokens ?? limits.burst) + ((now - (prior?.at ?? now)) / 1000) * limits.perSecond,
    );
    this.rememberBucket(this.visitorBuckets, key, { tokens: Math.max(0, tokens - 1), at: now });
    if (tokens < 1) return false;
    const release = this.hold(key, limits.concurrent);
    if (release) socket.once("close", release);
    return release !== undefined;
  }
  /** Every socket piped into a tunnel, by hostname label, so `block` can cut it. */
  private readonly bridged = new Map<NodeNet.Socket, string>();
  private revocationTimer: ReturnType<typeof setInterval> | undefined;
  private readonly options: RelayServerOptions;
  constructor(options: RelayServerOptions) {
    this.options = options;
    this.routers = routerAddresses(options.proxyProtocolFrom ?? []);
    this.trustedProxies = routerAddresses(options.trustedProxies ?? []);
    if (!options.behindProxy && !options.getSecureContext)
      throw new Error("getSecureContext is required unless behindProxy is enabled");
    if (!HOSTNAME.test(options.relayHost)) throw new Error("Invalid relay hostname");
    const publicDomain = options.publicDomain;
    if (publicDomain !== undefined) {
      if (!options.publicHosts) throw new Error("A public domain needs public hosts enabled");
      if (!HOSTNAME.test(publicDomain)) throw new Error("Invalid public domain");
      if (
        publicDomain === options.relayHost ||
        publicDomain.endsWith(`.${options.relayHost}`) ||
        options.relayHost.endsWith(`.${publicDomain}`)
      )
        throw new Error("The public domain must not overlap the relay host");
    }
    this.tls.on("tlsClientError", (_error, socket) => socket.destroy());
    this.control.on("upgrade", (request, socket, head) => {
      if (
        request.url !== "/_hhh/tunnel" ||
        normalizeHostHeader(request.headers.host) !== this.options.relayHost
      ) {
        socket.destroy();
        return;
      }
      const address = this.clientAddress(request.socket);
      if (!this.allowUpgrade(address)) {
        socket.end(
          "HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }
      this.webSockets.handleUpgrade(request, socket, head, (ws) => {
        this.controlRelease.get(request.socket)?.();
        this.authenticate(ws, address);
      });
    });
  }
  private track(socket: NodeNet.Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);
    socket.once("close", () => this.sockets.delete(socket));
  }
  async start(): Promise<{ tlsPort: number; httpPort: number }> {
    const listen = (server: typeof this.httpsListener, port: number): Promise<void> =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, this.options.bindHost ?? "0.0.0.0", () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await listen(this.httpListener, this.options.httpPort ?? 80);
      if (!this.options.behindProxy) await listen(this.httpsListener, this.options.tlsPort ?? 443);
    } catch (error) {
      await this.close();
      throw error;
    }
    this.revocationTimer = setInterval(() => this.refreshRevocations(), 1000);
    this.revocationTimer.unref();
    const httpAddress = this.httpListener.address();
    if (!httpAddress || typeof httpAddress === "string") throw new Error("Listeners unavailable");
    if (this.options.behindProxy) return { tlsPort: 0, httpPort: httpAddress.port };
    const tlsAddress = this.httpsListener.address();
    if (!tlsAddress || typeof tlsAddress === "string") throw new Error("Listeners unavailable");
    return { tlsPort: tlsAddress.port, httpPort: httpAddress.port };
  }
  private peerDirectory(environment: EnrolledEnvironment) {
    const peers = this.options.state.peersFor(environment);
    const onlinePeers = peers.filter((slug) => {
      const target = this.tunnels.get(slug);
      return (
        target &&
        target.environment.userId === environment.userId &&
        target.ws.readyState === target.ws.OPEN
      );
    });
    const pairablePeers = onlinePeers.filter((slug) => this.tunnels.get(slug)?.acceptsAccountPair);
    return { peers, onlinePeers, pairablePeers };
  }
  private purgedAt = 0;
  refreshRevocations(): void {
    if (Date.now() - this.purgedAt >= TOKEN_PURGE_MS) {
      this.purgedAt = Date.now();
      try {
        this.options.state.purgeExpiredTokens();
      } catch (error) {
        console.error(`[relay] Could not remove expired tokens: ${String(error)}`);
      }
    }
    for (const [ip, bucket] of this.buckets)
      if (Date.now() - bucket.at > 60_000) this.buckets.delete(ip);
    for (const [ip, bucket] of this.visitorBuckets)
      if (Date.now() - bucket.at > 60_000) this.visitorBuckets.delete(ip);
    for (const [ip, bucket] of this.authBuckets)
      if (Date.now() - bucket.at > 60_000) this.authBuckets.delete(ip);
    for (const [ip, bucket] of this.upgradeBuckets)
      if (Date.now() - bucket.at > 60_000) this.upgradeBuckets.delete(ip);
    try {
      this.closeBlocked();
      for (const [slug, tunnel] of this.tunnels) {
        if (tunnel.peerSnapshot === undefined) {
          if (this.options.state.get(slug)?.publicKey !== tunnel.publicKey) tunnel.mux.close();
          continue;
        }
        // Catch out-of-process enrollment and revocation too. Never send another account's
        // directory to an old socket after a revoke and re-link with the same key.
        const snapshot = JSON.stringify(this.peerDirectory(tunnel.environment));
        if (!this.options.state.isActiveAccountEnvironment(tunnel.environment)) {
          tunnel.mux.close();
        } else if (snapshot !== tunnel.peerSnapshot) {
          tunnel.peerSnapshot = snapshot;
          tunnel.mux.send({ type: FrameType.PEERS, streamId: 0, payload: Buffer.from(snapshot) });
        }
      }
    } catch (error) {
      // Without the state file a revoked environment looks the same as a valid one.
      if (this.tunnels.size)
        console.error(`[relay] Closing tunnels, revocations are unreadable: ${String(error)}`);
      for (const tunnel of this.tunnels.values()) tunnel.mux.close();
    }
  }
  /** Refuse one hostname label from now on and cut its live connections. */
  block(label: string): boolean {
    const added = this.options.state.block(label);
    this.closeBlocked();
    return added;
  }
  private closeBlocked(): void {
    if (!this.bridged.size) return;
    const blocked = new Set(this.options.state.blockedLabels());
    for (const [socket, label] of this.bridged) if (blocked.has(label)) socket.destroy();
  }
  revoke(slug: string): boolean {
    const removed = this.options.state.revoke(slug);
    this.tunnels.get(slug)?.mux.close();
    return removed;
  }
  private async handleControl(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ): Promise<void> {
    if (normalizeHostHeader(request.headers.host) !== this.options.relayHost) {
      response.writeHead(421).end();
      return;
    }
    const path = request.url?.split("?")[0] ?? "";
    if (
      request.method === "GET" &&
      path === "/" &&
      !request.headers.accept?.includes("text/html")
    ) {
      response
        .writeHead(200, { "content-type": "text/plain; charset=utf-8", vary: "Accept" })
        .end(
          "p0code relay is online. Link this address in Settings → Sharing & access → Self-hosted relay.\n",
        );
      return;
    }
    if (request.method === "GET" && request.url === "/healthz") {
      response
        .writeHead(200, { "content-type": "text/plain", "X-P0code-Relay": "health" })
        .end("ok\n");
      return;
    }
    // An unconfigured relay has no accounts (and no signup): its auth endpoints read as absent.
    const signup = this.options.allowSignup === true;
    const authConfigured = signup || this.options.state.userCount() > 0;
    if (path === "/" || path === "/portal" || path.startsWith("/portal/")) {
      return this.handlePortal(request, response, path, authConfigured);
    }
    if (path === "/_hhh/operator/session" || path === "/_hhh/operator/update") {
      return this.handleOperator(request, response, path);
    }
    if (path === "/_hhh/auth/config") {
      if (request.method !== "GET" || !authConfigured) response.writeHead(404).end();
      else
        this.json(response, 200, {
          signup,
          password: true,
          ...(this.options.behindProxy ? { behindProxy: true } : {}),
        });
      return;
    }
    if (path === "/_hhh/auth/enroll" || path === "/_hhh/auth/register") {
      if (request.method !== "POST" || !authConfigured) {
        response.writeHead(404).end();
        return;
      }
      if (path === "/_hhh/auth/register" && !signup) {
        response.writeHead(404).end();
        return;
      }
      if (!this.allowAuthAttempt(this.clientAddress(request.socket))) {
        response.writeHead(429).end();
        return;
      }
      let body: unknown;
      try {
        body = await this.readJsonBody(request);
      } catch (error) {
        if (!response.headersSent) {
          if (error instanceof BodyTooLarge) {
            response.writeHead(413, { connection: "close" }).end();
            request.destroy();
          } else response.writeHead(400).end();
        }
        return;
      }
      if (path === "/_hhh/auth/register") await this.register(response, body);
      else await this.enrollForUser(response, body);
      return;
    }
    if (request.method !== "POST" || request.url !== "/_hhh/enroll") {
      response.writeHead(404).end();
      return;
    }
    if (!this.allowAttempt(this.clientAddress(request.socket))) {
      response.writeHead(429).end();
      return;
    }
    try {
      const body = await this.readJsonBody(request);
      if (
        !body ||
        typeof body !== "object" ||
        !("token" in body) ||
        typeof body.token !== "string" ||
        !("publicKey" in body) ||
        typeof body.publicKey !== "string" ||
        ("desiredSlug" in body && typeof body.desiredSlug !== "string")
      )
        throw new Error("Invalid enrollment");
      const env = this.options.state.enroll(
        body.token,
        body.publicKey,
        "desiredSlug" in body ? (body.desiredSlug as string) : undefined,
      );
      this.json(response, 201, {
        slug: env.slug,
        relayHost: this.options.relayHost,
        ...(this.options.behindProxy ? { behindProxy: true } : {}),
      });
    } catch (error) {
      if (!response.headersSent) {
        if (error instanceof BodyTooLarge) {
          response.writeHead(413, { connection: "close" }).end("Enrollment rejected");
          request.destroy();
        } else if (error instanceof LinkConflictError)
          response.writeHead(409).end("Enrollment conflict");
        else response.writeHead(400).end("Enrollment rejected");
      }
    }
  }
  private async handlePortal(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    path: string,
    accounts: boolean,
  ): Promise<void> {
    const { state, relayHost } = this.options;
    const token = request.headers.cookie?.match(
      /(?:^|;\s*)__Host-p0relay=([A-Za-z0-9_-]{43})(?:;|$)/,
    )?.[1];
    // A browser preference, never a credential. Match it only against this account's live tunnels.
    const preferred = request.headers.cookie?.match(
      /(?:^|;\s*)__Host-p0relay-machine=([a-z][a-z0-9]{5,31})(?:;|$)/,
    )?.[1];
    const rememberMachine = (slug: string) =>
      response.appendHeader(
        "Set-Cookie",
        `__Host-p0relay-machine=${slug}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${slug ? 30 * 24 * 60 * 60 : 0}`,
      );
    const operator = path === "/portal/operator";
    const updatesEnabled = this.options.updater?.canUpdate === true;
    const signIn = (status: number, error?: string) => {
      response
        .writeHead(status, portalHeaders)
        .end(
          operator ? operatorSignInPage(relayHost, error) : signInPage(relayHost, accounts, error),
        );
    };
    const setSession = (session?: string) => {
      if (session !== undefined) {
        if (token) state.signOut(token);
        response.setHeader(
          "Set-Cookie",
          `__Host-p0relay=${session}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${session ? PORTAL_SESSION_SECONDS : 0}`,
        );
        if (!session) rememberMachine("");
      }
    };
    const redirect = (location: string, session?: string) => {
      setSession(session);
      response.writeHead(303, { location, "cache-control": "no-store" }).end();
    };
    const openWorkspace = async (session: string, selected?: string) => {
      const viewer = state.portalSession(session);
      if (viewer?.role !== "account") return false;
      const online = viewer.environments.filter(
        (env) => this.tunnels.get(env.slug)?.publicKey === env.publicKey,
      );
      const machine =
        selected !== undefined
          ? online.find((env) => env.slug === selected)
          : (online.find((env) => env.slug === preferred) ??
            online.find((env) => this.canPairMachine(env.slug)) ??
            online[0]);
      if (!machine) return false;
      // Mint only for an exact-origin form submission. GET may reuse the machine's session.
      const code =
        request.method === "POST" && this.canPairMachine(machine.slug)
          ? await this.pairPortalMachine(session, machine.slug)
          : null;
      if (this.tunnels.get(machine.slug)?.publicKey !== machine.publicKey) return false;
      if (selected !== undefined) rememberMachine(machine.slug);
      response.writeHead(200, portalHeaders).end(workspacePage(relayHost, machine.slug, code));
      return true;
    };
    if (
      request.method === "GET" &&
      ["/", "/portal", "/portal/login", "/portal/operator"].includes(path)
    ) {
      if (path === "/") response.setHeader("vary", "Accept");
      const viewer = token && state.portalSession(token);
      if (!viewer || (operator && viewer.role !== "operator")) return signIn(200);
      if (path === "/" && token && (await openWorkspace(token))) return;
      const admin = viewer.role === "operator";
      const environments = admin ? state.list() : viewer.environments;
      const machines = environments.map((env) => ({
        slug: env.slug,
        online: this.tunnels.get(env.slug)?.publicKey === env.publicKey,
        owner: env.userId,
      }));
      response
        .writeHead(200, portalHeaders)
        .end(
          admin
            ? operatorPage(
                relayHost,
                machines,
                state.listUsers(),
                state.updateAccounts(),
                updatesEnabled,
              )
            : machinesPage(relayHost, machines, viewer, updatesEnabled),
        );
      return;
    }
    if (
      request.method !== "POST" ||
      ![
        "/portal/login",
        "/portal/open",
        "/portal/operator",
        "/portal/logout",
        "/portal/revoke",
        "/portal/update-permission",
        "/portal/update-code",
      ].includes(path)
    ) {
      response.writeHead(404).end();
      return;
    }
    // Sibling environment origins are same-site, but must never control the relay.
    if (
      request.headers.origin !== "https://" + relayHost ||
      request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded"
    ) {
      response.writeHead(403).end();
      return;
    }
    if (path === "/portal/logout") return redirect("/", "");
    const login = operator || path === "/portal/login";
    if (login && !this.allowAuthAttempt(this.clientAddress(request.socket))) {
      return signIn(429, "Too many sign-in attempts. Try again in a minute.");
    }
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await this.readBody(request));
    } catch (error) {
      response.writeHead(error instanceof BodyTooLarge ? 413 : 400).end();
      return;
    }
    if (login) {
      try {
        const session = operator
          ? state.signInOperator(form.get("code")?.trim() ?? "")
          : accounts &&
            (await state.signInAccount(form.get("username") ?? "", form.get("password") ?? ""));
        if (!session)
          return signIn(
            401,
            operator ? "Invalid or expired operator code." : "Invalid username or password.",
          );
        if (operator) return redirect("/portal/operator", session);
        setSession(session);
        if (await openWorkspace(session)) return;
        return redirect("/portal");
      } catch (error) {
        if (error instanceof RelayBusyError) return signIn(429, "Relay busy. Try again shortly.");
        throw error;
      }
    }
    if (path === "/portal/open") {
      if (!token || state.portalSession(token)?.role !== "account") {
        response.writeHead(403).end();
        return;
      }
      if (!(await openWorkspace(token, form.get("slug") ?? ""))) redirect("/portal");
      return;
    }
    if (path === "/portal/update-code") {
      const code = token && updatesEnabled && state.issueUpdateCode(token);
      if (!code) response.writeHead(403).end();
      else response.writeHead(200, portalHeaders).end(updateCodePage(code));
      return;
    }
    if (!token || state.portalSession(token)?.role !== "operator") {
      response.writeHead(403).end();
      return;
    }
    if (path === "/portal/update-permission") {
      const action = form.get("action");
      const allow = action === "allow";
      if (
        (allow ? !updatesEnabled : action !== "revoke") ||
        !state.setUpdatePermission(
          form.get("username") ?? "",
          Number(form.get("createdAt") ?? "NaN"),
          allow,
        )
      ) {
        response
          .writeHead(409, { "cache-control": "no-store" })
          .end("Account or update settings changed. Refresh the portal and try again.");
        return;
      }
      return redirect("/portal/operator");
    }
    this.revoke(form.get("slug") ?? "");
    redirect("/portal/operator");
  }
  /**
   * The update API takes a one-time operator or update code. Only the former grants
   * operator access. Never accept the browser's cookie in place of a bearer token.
   */
  private async handleOperator(
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    path: string,
  ): Promise<void> {
    const { state, updater } = this.options;
    const body = async (field: string): Promise<string | undefined> => {
      try {
        const value: unknown = await this.readJsonBody(request);
        const text = value && typeof value === "object" ? Reflect.get(value, field) : undefined;
        return typeof text === "string" ? text : undefined;
      } catch {
        return undefined;
      }
    };
    if (path === "/_hhh/operator/session" && request.method === "POST") {
      if (!this.allowAuthAttempt(this.clientAddress(request.socket))) {
        response.writeHead(429).end();
        return;
      }
      const code = (await body("code"))?.trim() ?? "";
      const session = state.signInOperator(code) ?? state.openUpdateSession(code);
      if (session) this.json(response, 201, { token: session });
      else response.writeHead(401).end();
      return;
    }
    const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    const start = path === "/_hhh/operator/update" && request.method === "POST";
    // Recheck permission after the asynchronous read, immediately before requesting the update.
    const version = token && start ? await body("version") : undefined;
    if (!token || !state.authorizeUpdate(token, start)) {
      response.writeHead(401).end();
      return;
    }
    if (path === "/_hhh/operator/session" && request.method === "DELETE") {
      state.signOut(token);
      response.writeHead(204).end();
      return;
    }
    if (path === "/_hhh/operator/update" && request.method === "GET") {
      this.json(response, 200, {
        version: updater?.version ?? null,
        update: updater?.status() ?? null,
      });
      return;
    }
    if (start) {
      try {
        if (!updater)
          throw new RelayUpdateRefusedError(501, "This relay cannot be updated from p0code.");
        const update = await updater.request(version ?? "");
        console.log(`[relay] Requested an update to ${update.target}`);
        this.json(response, 202, update);
      } catch (error) {
        if (!(error instanceof RelayUpdateRefusedError)) throw error;
        this.json(response, error.status, { error: error.message });
      }
      return;
    }
    response.writeHead(404).end();
  }
  private json(response: NodeHttp.ServerResponse, status: number, value: unknown): void {
    response
      .writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify(value));
  }
  /** Reads one small JSON body; passwords and hashes never reach a log line here. */
  private async readJsonBody(request: NodeHttp.IncomingMessage): Promise<unknown> {
    return JSON.parse(await this.readBody(request));
  }
  private async readBody(request: NodeHttp.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of request) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array);
      size += chunk.length;
      if (size > AUTH_BODY_LIMIT) throw new BodyTooLarge();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
  }
  private async enrollForUser(response: NodeHttp.ServerResponse, body: unknown): Promise<void> {
    if (
      !body ||
      typeof body !== "object" ||
      !("username" in body) ||
      typeof body.username !== "string" ||
      !("password" in body) ||
      typeof body.password !== "string" ||
      !("publicKey" in body) ||
      typeof body.publicKey !== "string" ||
      ("desiredSlug" in body && typeof body.desiredSlug !== "string")
    ) {
      response.writeHead(400).end("Invalid request");
      return;
    }
    try {
      const env = await this.options.state.enrollForUser({
        username: body.username,
        password: body.password,
        publicKey: body.publicKey,
        ...("desiredSlug" in body ? { desiredSlug: body.desiredSlug as string } : {}),
      });
      this.json(response, 201, {
        slug: env.slug,
        relayHost: this.options.relayHost,
        ...(this.options.behindProxy ? { behindProxy: true } : {}),
      });
    } catch (error) {
      if (error instanceof InvalidCredentialsError)
        response.writeHead(401).end("Invalid credentials");
      else if (error instanceof RelayBusyError) response.writeHead(429).end();
      else if (error instanceof LinkConflictError) response.writeHead(409).end(error.message);
      else response.writeHead(400).end("Invalid request");
    }
  }
  /**
   * Creates an account when signup is on. A name that already exists answers like a new one and is
   * left untouched, so signup cannot be used to list accounts.
   */
  private async register(response: NodeHttp.ServerResponse, body: unknown): Promise<void> {
    if (
      !body ||
      typeof body !== "object" ||
      !("username" in body) ||
      typeof body.username !== "string" ||
      !("password" in body) ||
      typeof body.password !== "string"
    ) {
      response.writeHead(400).end("Registration failed");
      return;
    }
    try {
      await this.options.state.addUser(body.username, body.password);
    } catch (error) {
      if (error instanceof RelayBusyError) {
        response.writeHead(429).end();
        return;
      }
      if (!(error instanceof UserExistsError)) {
        response.writeHead(400).end("Registration failed");
        return;
      }
    }
    this.json(response, 201, { username: body.username.trim().toLowerCase() });
  }
  private currentPairingTunnel(tunnel: Tunnel): boolean {
    return (
      tunnel.ws.readyState === tunnel.ws.OPEN &&
      this.tunnels.get(tunnel.environment.slug) === tunnel &&
      this.options.state.isActiveAccountEnvironment(tunnel.environment)
    );
  }

  canPairMachine(slug: string): boolean {
    const target = this.tunnels.get(slug);
    return Boolean(target?.acceptsAccountPair && this.currentPairingTunnel(target));
  }

  async pairPortalMachine(token: string, slug: string): Promise<string | null> {
    const target = this.tunnels.get(slug);
    if (!target?.acceptsAccountPair) return null;
    const allowed = () => {
      const session = this.options.state.portalSession(token);
      return (
        session?.role === "account" &&
        session.username === target.environment.userId &&
        session.environments.some((env) => env.slug === slug && env.publicKey === target.publicKey)
      );
    };
    return this.pairMachine(target, null, allowed);
  }

  private async pairPeerMachine(
    source: Tunnel,
    slug: string,
    expectedEnvironmentId: string | null,
  ): Promise<string | null> {
    const target = this.tunnels.get(slug);
    if (
      !expectedEnvironmentId ||
      !target?.acceptsAccountPair ||
      target === source ||
      !source.environment.userId ||
      source.environment.userId !== target.environment.userId
    )
      return null;
    return this.pairMachine(target, expectedEnvironmentId, () => this.currentPairingTunnel(source));
  }

  private async pairMachine(
    target: Tunnel,
    expectedEnvironmentId: string | null,
    allowed: () => boolean,
  ): Promise<string | null> {
    const pairing = target.mux.accountPairing;
    if (!pairing || !allowed() || !this.currentPairingTunnel(target)) return null;
    const code = await pairing.request(target.environment.slug, expectedEnvironmentId);
    // A sign-out, revocation or tunnel replacement while the request was pending invalidates it.
    return code && allowed() && this.currentPairingTunnel(target) ? code : null;
  }

  private authenticate(ws: WebSocket, address: string | undefined): void {
    const challenge = new HandshakeChallenge(this.options.relayHost);
    const timeout = setTimeout(() => ws.terminate(), 10_000);
    let authenticated = false;
    ws.on("error", () => {});
    ws.once("close", () => {
      clearTimeout(timeout);
      if (!authenticated) this.allowAttempt(address);
    });
    // ws would answer every ping, queueing replies for a peer that never reads them.
    let ponging = false;
    ws.on("ping", (data) => {
      if (ponging || ws.readyState !== ws.OPEN) return;
      ponging = true;
      ws.pong(data, false, () => {
        ponging = false;
      });
    });
    ws.send(JSON.stringify({ type: "challenge", nonce: challenge.nonce }));
    ws.once("message", (data, binary) => {
      try {
        if (binary) throw new Error("Expected auth");
        const body: unknown = JSON.parse(websocketBytes(data).toString());
        if (
          !body ||
          typeof body !== "object" ||
          !("type" in body) ||
          body.type !== "authenticate" ||
          !("slug" in body) ||
          typeof body.slug !== "string" ||
          !("signature" in body) ||
          typeof body.signature !== "string"
        )
          throw new Error("Invalid auth");
        const env = this.options.state.get(body.slug);
        if (!env || !challenge.verify(env.publicKey, body.slug, body.signature))
          throw new Error("Auth rejected");
        authenticated = true;
        clearTimeout(timeout);
        const peerLimit = "maxStreams" in body ? body.maxStreams : 128;
        if (
          typeof peerLimit !== "number" ||
          !Number.isInteger(peerLimit) ||
          peerLimit < 1 ||
          peerLimit > 65535
        )
          throw new Error("Invalid stream limit");
        const maxStreams = Math.min(this.options.maxStreams ?? 128, peerLimit);
        const maxWindow = negotiateWindow("maxWindow" in body ? body.maxWindow : undefined);
        const accountPairing =
          "accountPairing" in body &&
          body.accountPairing === true &&
          env.userId !== null &&
          this.options.state.isActiveAccountEnvironment(env);
        const directory =
          accountPairing && "peerUpdates" in body && body.peerUpdates === true
            ? this.peerDirectory(env)
            : undefined;
        ws.send(
          JSON.stringify({
            type: "authenticated",
            ...(accountPairing ? { accountPairing: true, accountName: env.userId } : {}),
            maxStreams,
            maxWindow,
            ...(directory ?? { peers: this.options.state.peersFor(env) }),
            deployOrigins: this.options.deployOrigins ?? [],
            features: [
              ...(this.options.publicHosts ? ["public-hosts"] : []),
              ...(this.options.behindProxy ? ["behind-proxy"] : []),
            ],
            ...(this.options.publicDomain ? { publicDomain: this.options.publicDomain } : {}),
            ...(this.options.updater?.version ? { version: this.options.updater.version } : {}),
            ...(this.options.updater?.canUpdate ? { canUpdate: true } : {}),
          }),
        );
        const mux = new StreamMultiplexer(ws, {
          initiator: true,
          ...(accountPairing
            ? {
                onAccountPair: (slug: string, expectedEnvironmentId: string | null) =>
                  this.pairPeerMachine(tunnel, slug, expectedEnvironmentId),
              }
            : {}),
          maxStreams,
          maxWindow,
          idleTimeoutMs: (metadata, replied) =>
            isVisitorLabel(metadata) && !replied
              ? (this.options.visitorIdleTimeoutMs ?? VISITOR_IDLE_TIMEOUT_MS)
              : (this.options.idleTimeoutMs ?? 120_000),
        });
        this.tunnels.get(body.slug)?.mux.close();
        const tunnel: Tunnel = {
          ws,
          mux,
          publicKey: env.publicKey,
          environment: env,
          ...(directory ? { peerSnapshot: JSON.stringify(directory) } : {}),
          acceptsAccountPair:
            accountPairing && "acceptsAccountPair" in body && body.acceptsAccountPair === true,
        };
        this.tunnels.set(body.slug, tunnel);
        mux.once("close", () => {
          if (this.tunnels.get(env.slug) === tunnel) this.tunnels.delete(env.slug);
        });
      } catch {
        clearTimeout(timeout);
        ws.close(1008, "Authentication rejected");
      }
    });
  }
  /**
   * `<slug>` and `<port>-<slug>` live under the relay host. `<name>-<slug>` lives under the public
   * domain when there is one, else the relay host, and only with public hosts on. The environment
   * decides whether a name exists; the relay keeps no registry.
   */
  private hostLabel(hostname: string): (HostLabel & { label: string }) | undefined {
    const { relayHost, publicDomain, publicHosts } = this.options;
    const underPublic = publicDomain !== undefined && hostname.endsWith(`.${publicDomain}`);
    const suffix = `.${underPublic ? publicDomain : relayHost}`;
    if (!hostname.endsWith(suffix)) return undefined;
    const label = hostname.slice(0, -suffix.length);
    const parsed = parseHostLabel(label);
    if (!parsed) return undefined;
    if (parsed.name === undefined) return underPublic ? undefined : { label, ...parsed };
    if (!publicHosts || underPublic !== (publicDomain !== undefined)) return undefined;
    return { label, ...parsed };
  }
  private destination(
    hostname: string,
    kind: "http" | "tls" | "http-proxy",
    remoteAddr?: string,
  ): { tunnel: Tunnel; metadata: StreamLabel } | undefined {
    const host = this.hostLabel(hostname);
    if (!host || this.options.state.isBlocked(host.label)) return undefined;
    const tunnel = this.tunnels.get(host.slug);
    if (!tunnel || this.options.state.get(host.slug)?.publicKey !== tunnel.publicKey)
      return undefined;
    return {
      tunnel,
      metadata: {
        label: host.label,
        kind,
        ...(remoteAddr ? { remoteAddr } : {}),
        ...(host.port !== undefined ? { port: host.port } : {}),
        ...(host.name !== undefined ? { name: host.name } : {}),
      },
    };
  }
  /**
   * Opens the mux stream for a routed socket. Visitors leave the reserved streams to the bare
   * `<slug>`. The relay cannot tell the owner from a stranger there, so one source gets at most
   * the unreserved share and cannot take the whole tunnel.
   */
  private openStream(
    socket: NodeNet.Socket,
    { tunnel, metadata }: { tunnel: Tunnel; metadata: StreamLabel },
  ): MuxStream | undefined {
    const { maxStreams, streamCount } = tunnel.mux;
    const reserved = Math.min(OWNER_RESERVED_STREAMS, Math.floor(maxStreams / 2));
    const shared = maxStreams - reserved;
    if (isVisitorLabel(metadata)) {
      if (streamCount >= shared || !this.admitVisitor(socket)) return undefined;
    } else {
      const source = sourceKey(this.clientAddress(socket));
      const release = this.hold(`${metadata.label} ${source}`, shared);
      if (!release) return undefined;
      socket.once("close", release);
    }
    let stream: MuxStream;
    try {
      stream = tunnel.mux.open(metadata);
    } catch {
      return undefined;
    }
    this.bridged.set(socket, metadata.label);
    socket.once("close", () => this.bridged.delete(socket));
    return stream;
  }
  private bridge(
    socket: NodeNet.Socket,
    stream: MuxStream,
    initial: Buffer,
    // Set for plain HTTP, where a proxy in front may reuse the connection.
    http?: { readonly upgrade: boolean; readonly offline?: string | undefined },
  ): void {
    const offline = http?.offline;
    // A tunnel can reset or end before the machine answers. Never append HTML to a reply.
    const close = () => {
      if (offline && !stream.replied) {
        if (socket.writable) socket.end(offline);
      } else socket.destroy();
    };
    socket.once("error", () => stream.destroy());
    stream.once("error", close);
    socket.once("close", () => stream.destroy());
    stream.once("close", close);
    stream.write(initial, (error) => {
      if (error) close();
      else socket.pipe(stream);
    });
    if (offline) {
      stream.once("end", () => {
        if (stream.replied) socket.end();
        else close();
      });
    }
    if (http) pipeSingleReply(stream, socket, http.upgrade, { end: !offline });
    else stream.pipe(socket);
  }
  private async routeTls(socket: NodeNet.Socket): Promise<void> {
    const hello = await readClientHello(socket);
    if (hello.servername === this.options.relayHost) {
      // Keep the peeked bytes buffered until TLSSocket takes ownership of the socket.
      socket.unshift(hello.bytes);
      this.tls.emit("connection", socket);
      return;
    }
    const destination = this.destination(hello.servername, "tls", this.clientAddress(socket));
    const stream = destination && this.openStream(socket, destination);
    if (!stream) {
      socket.destroy();
      return;
    }
    this.bridge(socket, stream, hello.bytes);
  }
  private routeHttp(socket: NodeNet.Socket): void {
    let bytes = Buffer.alloc(0);
    // Runs on after a direct reply, since a half-open client may never close its side.
    const timer = setTimeout(() => socket.destroy(), this.options.controlTimeoutMs ?? 10_000);
    socket.once("close", () => clearTimeout(timer));
    const onData = (chunk: Buffer): void => {
      try {
        route(chunk);
      } catch {
        socket.destroy();
      }
    };
    const route = (chunk: Buffer): void => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 16 * 1024) {
        socket.destroy();
        return;
      }
      const end = bytes.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.pause();
      socket.off("data", onData);
      const lines = bytes.subarray(0, end).toString("latin1").split("\r\n");
      const request = /^([A-Z]+) (\/[^\s]*|\*) HTTP\/1\.[01]$/.exec(lines.shift() ?? "");
      const hosts = lines.filter((line) => /^host:/i.test(line));
      const hostname = hosts.length === 1 ? normalizeHostHeader(hosts[0]?.slice(5)) : undefined;
      if (!request || !hostname || !/^[a-z0-9.-]+$/.test(hostname)) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (this.options.behindProxy) {
        const forwarded = forwardedClientAddress(
          lines,
          this.clientAddress(socket),
          this.trustedProxies,
        );
        if (forwarded !== undefined) this.clientAddresses.set(socket, forwarded);
        if (hostname === this.options.relayHost) {
          clearTimeout(timer);
          this.acceptControl(socket);
          if (!socket.destroyed) {
            socket.unshift(bytes);
            socket.resume();
          }
          return;
        }
        const ownDomain = (domain: string | undefined): boolean =>
          domain !== undefined && (hostname === domain || hostname.endsWith(`.${domain}`));
        if (!ownDomain(this.options.relayHost) && !ownDomain(this.options.publicDomain)) {
          socket.end(
            "HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
          );
          return;
        }
        const destination = this.destination(hostname, "http-proxy", this.clientAddress(socket));
        const host = destination?.metadata ?? this.hostLabel(hostname);
        const target = request[2] ?? "";
        const offline =
          host &&
          host.name === undefined &&
          host.port === undefined &&
          isAppNavigation(request[1] ?? "", target, lines)
            ? offlineResponse(this.options.relayHost, target)
            : undefined;
        const stream = destination && this.openStream(socket, destination);
        if (!stream) {
          const status = destination ? "503 Service Unavailable" : "502 Bad Gateway";
          socket.end(
            offline ??
              `HTTP/1.1 ${status}\r\nConnection: close\r\nX-P0code-Relay: proxy\r\nContent-Length: 0\r\n\r\n`,
          );
          return;
        }
        clearTimeout(timer);
        const head = rewriteProxiedHttpHead(bytes, end);
        this.bridge(socket, stream, head.bytes, { upgrade: head.upgrade, offline });
        return;
      }
      const ownDomain = (domain: string | undefined): boolean =>
        domain !== undefined && (hostname === domain || hostname.endsWith(`.${domain}`));
      if (!ownDomain(this.options.relayHost) && !ownDomain(this.options.publicDomain)) {
        socket.end(
          "HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }
      const path = request[2] ?? "/";
      const isChallenge = /^\/\.well-known\/acme-challenge\/[A-Za-z0-9_-]+$/.test(path);
      if (isChallenge && request[1] === "GET") {
        if (hostname === this.options.relayHost) {
          const value = this.options.challenges?.get(hostname, path);
          const body = value ?? "Not found";
          socket.end(
            `HTTP/1.1 ${value === undefined ? "404 Not Found" : "200 OK"}\r\nConnection: close\r\nContent-Type: text/plain\r\nX-P0code-Relay: http-01\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
          return;
        }
        const destination = this.destination(hostname, "http", this.clientAddress(socket));
        const stream = destination && this.openStream(socket, destination);
        if (stream) {
          clearTimeout(timer);
          this.bridge(socket, stream, bytes, { upgrade: false });
          return;
        }
      }
      if (isChallenge) {
        socket.end(
          "HTTP/1.1 404 Not Found\r\nX-P0code-Relay: http-01\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }
      socket.end(
        `HTTP/1.1 308 Permanent Redirect\r\nLocation: https://${hostname}${path}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    socket.on("data", onData);
    socket.resume();
  }
  async close(): Promise<void> {
    clearInterval(this.revocationTimer);
    for (const tunnel of this.tunnels.values()) tunnel.mux.close();
    for (const ws of this.webSockets.clients) ws.terminate();
    for (const socket of this.sockets) socket.destroy();
    this.control.closeAllConnections();
    this.webSockets.close();
    await Promise.all(
      [this.httpsListener, this.httpListener].map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
          }),
      ),
    );
  }
}
