import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeTls from "node:tls";
import type { ClientOptions } from "ws";
import * as NodeNet from "node:net";
import WebSocket from "ws";
import { signHandshake } from "./auth.ts";
import {
  MAX_WINDOW,
  negotiateWindow,
  parseHostLabel,
  StreamMultiplexer,
  websocketBytes,
  type MuxStream,
  type StreamLabel,
} from "./mux.ts";
import { HttpChallengeStore } from "./certificates.ts";

export type RelayConnectionSocket =
  | NodeTls.TLSSocket
  | (MuxStream & { readonly encrypted: true; readonly remoteAddress?: string });

export interface RelayTunnelClientOptions {
  relayUrl: string;
  slug: string;
  privateKey: string;
  challenges: HttpChallengeStore;
  getSecureContext: (hostname: string) => Promise<NodeTls.SecureContext>;
  onSecureConnection: (socket: RelayConnectionSocket, metadata: StreamLabel) => void;
  /**
   * Accept plaintext HTTP streams terminated by an upstream reverse proxy in front of the relay.
   * Must be opted into at link time so a relay linked for E2E TLS cannot downgrade streams.
   */
  allowBehindProxy?: boolean;
  /** Only for a trusted relay. The host must check opt-in and the target identity before issuing. */
  onAccountPair?: (expectedEnvironmentId: string | null) => Promise<string | null>;
  /**
   * Authorizes forwarded port (`<port>-<slug>`) and public tunnel (`<name>-<slug>`) labels.
   * Called before any certificate is requested, so a refused label never triggers ACME.
   */
  allowLabel?: (label: { port: number } | { name: string }) => boolean;
  webSocketOptions?: Pick<ClientOptions, "ca" | "rejectUnauthorized"> & {
    lookup?: NodeNet.LookupFunction;
  };
  maxStreams?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
}
/** What the relay advertised when it authenticated this environment. */
export interface RelayInfo {
  /** `"public-hosts"` when the relay routes `<name>-<slug>` hostnames. */
  features: readonly string[];
  /** Domain that `<name>-<slug>` hostnames live under, when not the relay host. */
  publicDomain?: string;
  peers?: readonly string[];
  /** Live subsets of peers. Absent when the relay only supports a handshake snapshot. */
  onlinePeers?: readonly string[];
  pairablePeers?: readonly string[];
  accountPairing?: boolean;
  accountName?: string;
  deployOrigins?: readonly string[];
  /** The relay's release. Missing for older relays and builds that are not a release. */
  version?: string;
  /** The relay's operator set it up to install releases requested from p0code. */
  canUpdate?: boolean;
}
export class RelayTunnelClient extends NodeEvents.EventEmitter {
  /** Set while connected; undefined before the first authentication. */
  relayInfo: RelayInfo | undefined;
  private ws: WebSocket | undefined;
  private mux: StreamMultiplexer | undefined;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly challengeServer = NodeHttp.createServer((request, response) => {
    const host = request.headers.host?.split(":")[0] ?? "";
    const value =
      request.method === "GET" ? this.options.challenges.get(host, request.url ?? "") : undefined;
    response.writeHead(value === undefined ? 404 : 200, {
      "content-type": "text/plain",
      connection: "close",
    });
    response.end(value ?? "Not found");
  });
  private readonly options: RelayTunnelClientOptions;
  constructor(options: RelayTunnelClientOptions) {
    super();
    this.options = options;
    if (!/^[a-z][a-z0-9]{5,31}$/.test(options.slug)) throw new Error("Invalid relay slug");
    if (new URL(options.relayUrl).protocol !== "https:") throw new Error("Relay requires HTTPS");
  }
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.mux?.close();
    this.ws?.terminate();
    this.challengeServer.closeAllConnections();
  }
  async requestAccountPair(slug: string, expectedEnvironmentId: string): Promise<string | null> {
    const mux = this.mux;
    if (this.stopped || !mux?.accountPairing || slug === this.options.slug) return null;
    const code = await mux.accountPairing.request(slug, expectedEnvironmentId);
    return !this.stopped && this.mux === mux && this.ws?.readyState === WebSocket.OPEN
      ? code
      : null;
  }
  private report(error: unknown): void {
    this.emit("connectionError", error instanceof Error ? error : new Error(String(error)));
  }
  private connect(): void {
    if (this.stopped) return;
    const url = new URL("/_hhh/tunnel", this.options.relayUrl);
    if (url.protocol !== "https:") throw new Error("Relay requires HTTPS");
    const relayHost = url.hostname;
    url.protocol = "wss:";
    const ws = new WebSocket(url, {
      ...this.options.webSocketOptions,
      maxPayload: 64 * 1024,
      perMessageDeflate: false,
      // Masking protects plaintext proxies. Inside TLS it only costs CPU, and ws skips a zero mask.
      generateMask: (mask) => mask.fill(0),
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    let authenticated = false;
    let failureReported = false;
    const report = (error: unknown): void => {
      failureReported = true;
      this.report(error);
    };
    const authTimer = setTimeout(() => ws.terminate(), 10_000);
    const authenticate = (data: WebSocket.RawData, binary: boolean): void => {
      if (this.stopped || this.ws !== ws) return;
      try {
        if (binary) throw new Error("Unexpected auth message");
        const value: unknown = JSON.parse(websocketBytes(data).toString());
        if (!value || typeof value !== "object" || !("type" in value))
          throw new Error("Invalid auth response");
        if (value.type === "challenge" && "nonce" in value && typeof value.nonce === "string") {
          ws.send(
            JSON.stringify({
              type: "authenticate",
              accountPairing: true,
              peerUpdates: true,
              acceptsAccountPair: Boolean(this.options.onAccountPair),
              slug: this.options.slug,
              maxStreams: this.options.maxStreams ?? 128,
              maxWindow: MAX_WINDOW,
              signature: signHandshake(
                this.options.privateKey,
                relayHost,
                this.options.slug,
                value.nonce,
              ),
            }),
          );
        } else if (value.type === "authenticated") {
          clearTimeout(authTimer);
          authenticated = true;
          ws.off("message", authenticate);
          const maxStreams = "maxStreams" in value ? value.maxStreams : 128;
          if (
            typeof maxStreams !== "number" ||
            !Number.isInteger(maxStreams) ||
            maxStreams < 1 ||
            maxStreams > (this.options.maxStreams ?? 128)
          )
            throw new Error("Invalid stream limit");
          const relayInfo = parseRelayInfo(value);
          const mux = new StreamMultiplexer(ws, {
            initiator: false,
            ...(relayInfo.accountPairing && relayInfo.onlinePeers
              ? {
                  onPeers: (payload: Buffer) => {
                    if (this.stopped || this.ws !== ws) return;
                    const update: unknown = JSON.parse(payload.toString());
                    if (!update || typeof update !== "object")
                      throw new Error("Invalid peer update");
                    const peers = parsePeerInfo(update);
                    if (!peers.onlinePeers) throw new Error("Incomplete peer update");
                    Object.assign(relayInfo, peers);
                  },
                }
              : {}),
            ...(relayInfo.accountPairing
              ? {
                  onAccountPair: async (slug: string, expectedEnvironmentId: string | null) => {
                    if (
                      this.stopped ||
                      this.ws !== ws ||
                      slug !== this.options.slug ||
                      !this.options.onAccountPair ||
                      (relayInfo.features.includes("behind-proxy") &&
                        !this.options.allowBehindProxy)
                    ) {
                      return null;
                    }
                    return this.options.onAccountPair(expectedEnvironmentId);
                  },
                }
              : {}),
            maxStreams,
            maxWindow: negotiateWindow("maxWindow" in value ? value.maxWindow : undefined),
          });
          this.mux = mux;
          mux.on("stream", (stream: MuxStream) => this.accept(stream, relayHost, relayInfo));
          this.attempt = 0;
          this.relayInfo = relayInfo;
          this.emit("connected", relayInfo);
        } else throw new Error("Authentication rejected");
      } catch (error) {
        report(error);
        ws.terminate();
      }
    };
    ws.on("message", authenticate);
    ws.on("error", report);
    ws.once("close", (code: number, reason: Buffer) => {
      clearTimeout(authTimer);
      if (this.ws !== ws) return;
      // A relay that rejects the handshake closes instead of sending an auth error.
      if (!authenticated && !failureReported && !this.stopped)
        this.report(
          new Error(
            `Relay closed the connection (${code ?? "unknown"})${reason ? `: ${reason.toString()}` : ""}`,
          ),
        );
      this.relayInfo = undefined;
      this.emit("disconnected");
      if (this.stopped) return;
      const maximum = Math.min(
        this.options.backoffCapMs ?? 30_000,
        (this.options.backoffBaseMs ?? 500) * 2 ** Math.min(this.attempt++, 16),
      );
      this.timer = setTimeout(() => this.connect(), maximum * (0.5 + Math.random() * 0.5));
      this.timer.unref();
    });
  }
  private accept(stream: MuxStream, relayHost: string, relayInfo: RelayInfo): void {
    const metadata = stream.metadata;
    const label = parseHostLabel(metadata.label);
    if (
      !label ||
      label.slug !== this.options.slug ||
      label.port !== metadata.port ||
      label.name !== metadata.name
    ) {
      stream.destroy();
      return;
    }
    const prefix =
      label.port !== undefined
        ? { port: label.port }
        : label.name !== undefined
          ? { name: label.name }
          : undefined;
    if (prefix && !this.options.allowLabel?.(prefix)) {
      stream.destroy();
      return;
    }
    if (metadata.kind === "http") {
      this.challengeServer.emit("connection", stream);
      return;
    }
    if (metadata.kind === "http-proxy") {
      if (!this.options.allowBehindProxy || !relayInfo.features.includes("behind-proxy")) {
        stream.destroy();
        return;
      }
      const proxied = Object.assign(stream, {
        encrypted: true as const,
        ...(metadata.remoteAddr ? { remoteAddress: metadata.remoteAddr } : {}),
      });
      try {
        this.options.onSecureConnection(proxied, metadata);
      } catch {
        stream.destroy();
      }
      return;
    }
    // Names live under the public domain when the relay has one; everything else under the relay.
    const domain = label.name !== undefined ? (relayInfo.publicDomain ?? relayHost) : relayHost;
    const hostname = `${metadata.label}.${domain}`;
    const tls = new NodeTls.TLSSocket(stream, {
      isServer: true,
      ALPNProtocols: ["http/1.1"],
      SNICallback: (servername, callback) => {
        if (servername !== hostname) {
          callback(new Error("SNI differs from stream label"));
          return;
        }
        void this.options.getSecureContext(servername).then(
          (context) => callback(null, context),
          (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
        );
      },
    });
    const timer = setTimeout(() => tls.destroy(new Error("TLS handshake timeout")), 30_000);
    tls.once("close", () => clearTimeout(timer));
    // A visitor aborting one forwarded connection is not a tunnel failure; reporting it here
    // would pin the shared relay status until the tunnel reconnects.
    tls.on("error", () => stream.destroy());
    tls.once("secure", () => {
      clearTimeout(timer);
      if (!tls.servername || tls.servername !== hostname) {
        tls.destroy();
        return;
      }
      try {
        this.options.onSecureConnection(tls, metadata);
      } catch {
        tls.destroy();
      }
    });
  }
}

function parsePeerInfo(value: object): Pick<RelayInfo, "peers" | "onlinePeers" | "pairablePeers"> {
  const peers =
    "peers" in value && Array.isArray(value.peers)
      ? value.peers
          .slice(0, 64)
          .filter(
            (slug: unknown): slug is string =>
              typeof slug === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug),
          )
      : [];
  if (!("onlinePeers" in value) || !("pairablePeers" in value))
    return peers.length ? { peers } : {};
  const { onlinePeers, pairablePeers } = value;
  if (
    !Array.isArray(onlinePeers) ||
    !Array.isArray(pairablePeers) ||
    onlinePeers.length > 64 ||
    pairablePeers.length > 64
  )
    throw new Error("Invalid relay peer list");
  const online = peers.filter((slug) => onlinePeers.includes(slug));
  return {
    peers,
    onlinePeers: online,
    pairablePeers: online.filter((slug) => pairablePeers.includes(slug)),
  };
}

function parseRelayInfo(value: object): RelayInfo {
  const features = "features" in value ? value.features : [];
  if (!Array.isArray(features) || !features.every((entry) => typeof entry === "string"))
    throw new Error("Invalid relay features");
  const publicDomain = "publicDomain" in value ? value.publicDomain : undefined;
  if (
    publicDomain !== undefined &&
    (typeof publicDomain !== "string" || !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(publicDomain))
  )
    throw new Error("Invalid relay public domain");
  const deployOrigins =
    "deployOrigins" in value && Array.isArray(value.deployOrigins)
      ? value.deployOrigins
          .slice(0, 32)
          .filter(
            (origin: unknown): origin is string =>
              typeof origin === "string" &&
              origin.length <= 256 &&
              origin.startsWith("https://") &&
              URL.canParse(origin) &&
              new URL(origin).origin === origin,
          )
      : [];
  const version =
    "version" in value &&
    typeof value.version === "string" &&
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(value.version) &&
    value.version.length <= 128
      ? value.version
      : undefined;
  return {
    features,
    ...("accountPairing" in value &&
    value.accountPairing === true &&
    "accountName" in value &&
    typeof value.accountName === "string" &&
    /^[a-z0-9][a-z0-9_.-]{2,31}$/.test(value.accountName)
      ? { accountPairing: true, accountName: value.accountName }
      : {}),
    ...(version ? { version } : {}),
    ...(version && "canUpdate" in value && value.canUpdate === true ? { canUpdate: true } : {}),
    ...(publicDomain ? { publicDomain } : {}),
    ...parsePeerInfo(value),
    ...(deployOrigins.length ? { deployOrigins } : {}),
  };
}
