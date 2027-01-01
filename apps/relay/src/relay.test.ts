import * as NodeSqlite from "node:sqlite";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vite-plus/test";
import { generateEnvironmentKeyPair } from "@t3tools/relay-tunnel/auth";
import {
  RelayTunnelClient,
  type RelayConnectionSocket,
  type RelayTunnelClientOptions,
} from "@t3tools/relay-tunnel/client";
import { HttpChallengeStore } from "@t3tools/relay-tunnel/certificates";
import type { StreamLabel, StreamMultiplexer } from "@t3tools/relay-tunnel/mux";
import { testCertificate } from "../../../packages/relay-tunnel/src/testing/certificate.ts";
import { InvalidCredentialsError, LinkConflictError, RelayBusyError, RelayState } from "./state.ts";
import { RelayServer, sourceKey, type RelayServerOptions } from "./server.ts";
import { RelayUpdateRefusedError } from "./updater.ts";

const lookup: NodeNet.LookupFunction = (_hostname, options, callback) => {
  if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};
function httpsRequest(
  options: NodeHttps.RequestOptions,
  body?: string,
): Promise<{
  status: number;
  body: string;
  headers: NodeHttp.IncomingHttpHeaders;
  fingerprint: string;
}> {
  return new Promise((resolve, reject) => {
    const req = NodeHttps.request(
      { ...options, rejectUnauthorized: false, lookup, agent: false },
      (res) => {
        const fingerprint = (res.socket as NodeTls.TLSSocket).getPeerCertificate().fingerprint256;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
            fingerprint,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
function plainRequest(
  port: number,
  host: string,
  path: string,
): Promise<{ status: number; body: string; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      { host: "127.0.0.1", port, path, headers: { host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
            location: res.headers.location,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
/** A relay on loopback plus a factory for environment tunnels; disposing stops all of it. */
async function startRelay(options: Partial<RelayServerOptions> = {}) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-"));
  const relayCert = testCertificate(directory, "relay.test");
  const envCert = testCertificate(directory, "*.relay.test", "env");
  const statePath = NodePath.join(directory, "state.sqlite");
  const state = new RelayState(statePath);
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(relayCert),
    ...options,
  });
  const ports = await relay.start();
  const clients: RelayTunnelClient[] = [];
  return {
    relay,
    state,
    statePath,
    envCert,
    ...ports,
    tunnel(privateKey: string, overrides: Partial<RelayTunnelClientOptions> = {}) {
      const client = new RelayTunnelClient({
        relayUrl: `https://relay.test:${ports.tlsPort}`,
        slug: "abcdef",
        privateKey,
        challenges: new HttpChallengeStore(),
        webSocketOptions: { rejectUnauthorized: false, lookup },
        getSecureContext: async () => NodeTls.createSecureContext(envCert),
        onSecureConnection: () => {},
        ...overrides,
      });
      clients.push(client);
      return client;
    },
    async [Symbol.asyncDispose]() {
      for (const client of clients) client.stop();
      await relay.close();
      state.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    },
  };
}
const ACCOUNT_PASSWORD = "correct horse battery";
/** GET without a body, POST with JSON; auth endpoints live on the relay's own host. */
function authRequest(
  port: number,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string; fingerprint: string }> {
  return httpsRequest(
    {
      hostname: "relay.test",
      port,
      path,
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" } }),
    },
    body === undefined ? undefined : JSON.stringify(body),
  );
}

it("enrolls over HTTPS, passes environment TLS/HTTP/WS and port hosts end to end, and revokes live tunnels", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-"));
  const relayCert = testCertificate(directory, "relay.test");
  const envCert = testCertificate(directory, "*.relay.test", "env");
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relayChallenges = new HttpChallengeStore();
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    challenges: relayChallenges,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(relayCert),
  });
  const app = NodeHttp.createServer((req, res) => res.end(`environment:${req.url}`));
  const forwarded = NodeHttp.createServer((_req, res) => res.end("forwarded loopback app"));
  const upgrades = new WebSocketServer({ noServer: true });
  app.on("upgrade", (req, socket, head) =>
    upgrades.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => ws.send(data.toString()));
    }),
  );
  forwarded.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(forwarded, "listening");
  const forwardedAddress = forwarded.address();
  if (!forwardedAddress || typeof forwardedAddress === "string") throw new Error("Missing port");
  const forwardedPort = forwardedAddress.port;
  const allowed: Array<{ port: number } | { name: string }> = [];
  let client: RelayTunnelClient | undefined;
  let replacement: RelayTunnelClient | undefined;
  let websocket: WebSocket | undefined;
  try {
    const ports = await relay.start();
    expect(
      (await httpsRequest({ hostname: "relay.test", port: ports.tlsPort, path: "/" })).body,
    ).toContain("p0code relay is online");
    expect((await plainRequest(ports.httpPort, "attacker.example", "/redirect")).status).toBe(421);
    const token = state.issueToken();
    const keys = generateEnvironmentKeyPair();
    const enrollment = await httpsRequest(
      {
        hostname: "relay.test",
        port: ports.tlsPort,
        path: "/_hhh/enroll",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      JSON.stringify({ token, publicKey: keys.publicKey, desiredSlug: "abcdef" }),
    );
    expect(enrollment.status).toBe(201);
    expect(JSON.parse(enrollment.body)).toEqual({ slug: "abcdef", relayHost: "relay.test" });
    expect(
      (
        await httpsRequest(
          { hostname: "relay.test", port: ports.tlsPort, path: "/_hhh/enroll", method: "POST" },
          JSON.stringify({ token, publicKey: keys.publicKey }),
        )
      ).status,
    ).toBe(400);
    const challenges = new HttpChallengeStore();
    challenges.set("abcdef.relay.test", "challenge-token", "proof");
    relayChallenges.set("relay.test", "relay-token", "relay-proof");
    const options = {
      relayUrl: `https://relay.test:${ports.tlsPort}`,
      slug: "abcdef",
      privateKey: keys.privateKey,
      challenges,
      webSocketOptions: { rejectUnauthorized: false, lookup },
      allowLabel: (label: { port: number } | { name: string }) => {
        allowed.push(label);
        return "port" in label && label.port === forwardedPort;
      },
      getSecureContext: async () => NodeTls.createSecureContext(envCert),
      onSecureConnection: (socket: RelayConnectionSocket, metadata: { port?: number }) => {
        if (metadata.port) {
          const local = NodeNet.connect({ host: "127.0.0.1", port: metadata.port });
          local.on("error", () => socket.destroy());
          socket.on("close", () => local.destroy());
          socket.pipe(local).pipe(socket);
        } else app.emit("connection", socket);
      },
    };
    client = new RelayTunnelClient(options);
    const connected = NodeEvents.EventEmitter.once(client, "connected");
    client.start();
    await connected;
    expect(client.relayInfo).toEqual({ features: [] });
    const reply = await httpsRequest({
      hostname: "abcdef.relay.test",
      port: ports.tlsPort,
      path: "/hello",
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe("environment:/hello");
    expect(reply.fingerprint).toBe(new NodeCrypto.X509Certificate(envCert.cert).fingerprint256);
    expect(reply.fingerprint).not.toBe(
      new NodeCrypto.X509Certificate(relayCert.cert).fingerprint256,
    );
    const portReply = await httpsRequest({
      hostname: `${forwardedPort}-abcdef.relay.test`,
      port: ports.tlsPort,
      path: "/",
    });
    expect(portReply.body).toBe("forwarded loopback app");
    expect(portReply.fingerprint).toBe(reply.fingerprint);
    websocket = new WebSocket(`wss://abcdef.relay.test:${ports.tlsPort}/ws`, {
      lookup,
      rejectUnauthorized: false,
    });
    await NodeEvents.EventEmitter.once(websocket, "open");
    const message = NodeEvents.EventEmitter.once(websocket, "message");
    websocket.send("encrypted upgrade");
    expect((await message)[0].toString()).toBe("encrypted upgrade");
    expect(
      await plainRequest(
        ports.httpPort,
        "abcdef.relay.test",
        "/.well-known/acme-challenge/challenge-token",
      ),
    ).toMatchObject({ status: 200, body: "proof" });
    expect(
      await plainRequest(ports.httpPort, "relay.test", "/.well-known/acme-challenge/relay-token"),
    ).toMatchObject({ status: 200, body: "relay-proof" });
    expect(await plainRequest(ports.httpPort, "abcdef.relay.test", "/hello")).toMatchObject({
      status: 308,
      location: "https://abcdef.relay.test/hello",
    });
    expect(
      (await httpsRequest({ hostname: "relay.test", port: ports.tlsPort, path: "/healthz" })).body,
    ).toBe("ok\n");
    await expect(
      httpsRequest({ hostname: "unknown.relay.test", port: ports.tlsPort, path: "/" }),
    ).rejects.toThrow();
    await expect(
      httpsRequest({ hostname: "1-abcdef.relay.test", port: ports.tlsPort, path: "/" }),
    ).rejects.toThrow();
    // Public hosts are off: a name label is refused at SNI and never reaches the environment.
    await expect(
      httpsRequest({ hostname: "docs-abcdef.relay.test", port: ports.tlsPort, path: "/" }),
    ).rejects.toThrow();
    expect(allowed.some((label) => "name" in label)).toBe(false);
    const disconnected = NodeEvents.EventEmitter.once(client, "disconnected");
    replacement = new RelayTunnelClient(options);
    const replacementConnected = NodeEvents.EventEmitter.once(replacement, "connected");
    replacement.start();
    await replacementConnected;
    await disconnected;
    client.stop();
    const replacementDisconnected = NodeEvents.EventEmitter.once(replacement, "disconnected");
    expect(relay.revoke("abcdef")).toBe(true);
    await replacementDisconnected;
    expect(state.list()).toEqual([]);
  } finally {
    websocket?.terminate();
    client?.stop();
    replacement?.stop();
    for (const ws of upgrades.clients) ws.terminate();
    upgrades.close();
    app.closeAllConnections();
    app.close();
    forwarded.closeAllConnections();
    await relay.close();
    await new Promise<void>((resolve) => forwarded.close(() => resolve()));
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("persists one-time hashed tokens and transactional slug reservations across admin processes", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-state-"));
  const path = NodePath.join(directory, "state.sqlite");
  const state = new RelayState(path);
  const other = new RelayState(path);
  try {
    const keys = generateEnvironmentKeyPair();
    const token = state.issueToken();
    expect((await NodeFSP.readFile(path)).includes(Buffer.from(token))).toBe(false);
    expect(() => other.enroll(token, "invalid", "abcdef")).toThrow();
    state.enroll(token, keys.publicKey, "abcdef");
    expect(() => other.enroll(token, keys.publicKey, "ghijkl")).toThrow();
    const next = other.issueToken();
    expect(() => state.enroll(next, keys.publicKey, "abcdef")).toThrow();
    expect(state.enroll(next, keys.publicKey, "ghijkl").slug).toBe("ghijkl");
    expect(other.list()).toHaveLength(2);
    const db = new NodeSqlite.DatabaseSync(path);
    try {
      db.prepare("INSERT INTO tokens (hash, expiresAt) VALUES (?, ?)").run("expired", 0);
      state.purgeExpiredTokens();
      expect(
        db.prepare("SELECT count(*) AS count FROM tokens WHERE expiresAt <= 0").get()?.count,
      ).toBe(0);
    } finally {
      db.close();
    }
    other.revoke("abcdef");
    expect(state.get("abcdef")).toBeUndefined();
    // Saved clients still trust a revoked hostname, so only its old key may take it back.
    const stranger = generateEnvironmentKeyPair().publicKey;
    const again = state.issueToken();
    expect(() => state.enroll(again, stranger, "abcdef")).toThrow("reserved");
    expect(state.enroll(again, keys.publicKey, "abcdef").slug).toBe("abcdef");
    state.revoke("abcdef");
    expect(other.release("abcdef")).toBe(true);
    expect(other.release("abcdef")).toBe(false);
    expect(state.enroll(state.issueToken(), stranger, "abcdef").slug).toBe("abcdef");
    state.revoke("abcdef");
    // Blocking is a public-name takedown only; a bare slug or port label would take down the
    // environment's own host without revoking it.
    expect(() => state.block("abcdef")).toThrow("public tunnel names");
    expect(() => state.block("3000-abcdef")).toThrow("public tunnel names");
    expect(() => state.unblock("abcdef")).toThrow("public tunnel names");
    expect(state.block("docs-abcdef")).toBe(true);
    expect(state.block("docs-abcdef")).toBe(false);
    expect(state.blockedLabels()).toEqual(["docs-abcdef"]);
    expect(state.unblock("docs-abcdef")).toBe(true);
  } finally {
    other.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("rate limits enrollment and tunnel attempts by source IP", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-rate-"));
  const fixture = testCertificate(directory, "relay.test");
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(fixture),
  });
  let ws: WebSocket | undefined;
  try {
    const ports = await relay.start();
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await httpsRequest(
        { hostname: "relay.test", port: ports.tlsPort, path: "/_hhh/enroll", method: "POST" },
        "{}",
      );
      expect(response.status).toBe(400);
    }
    expect(
      (
        await httpsRequest(
          { hostname: "relay.test", port: ports.tlsPort, path: "/_hhh/enroll", method: "POST" },
          "{}",
        )
      ).status,
    ).toBe(429);
    ws = new WebSocket(`wss://relay.test:${ports.tlsPort}/_hhh/tunnel`, {
      rejectUnauthorized: false,
      lookup,
    });
    const rejected = new Promise<number>((resolve) =>
      ws!.once("unexpected-response", (_, response) => {
        resolve(response.statusCode ?? 0);
        response.destroy();
        ws!.terminate();
      }),
    );
    ws.on("error", () => {});
    expect(await rejected).toBe(429);
  } finally {
    ws?.terminate();
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("keys visitor buckets by IPv6 /64 and evicts the oldest bucket instead of refusing new visitors", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-buckets-"));
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    // Two open connections per /64, so rotating the address inside one /64 is refused.
    visitorLimits: { concurrent: 2 },
    getSecureContext: async () => {
      throw new Error("unused");
    },
  });
  const fake = (remoteAddress: string): NodeNet.Socket =>
    ({ remoteAddress, once: () => undefined }) as unknown as NodeNet.Socket;
  const address = (index: number): string =>
    `2001:${(index >>> 16).toString(16)}:${(index & 0xffff).toString(16)}:1::1`;
  try {
    expect(sourceKey("2001:db8:1:2::1")).toBe(sourceKey("2001:db8:1:2:ffff:9:9:9"));
    expect(sourceKey("2001:db8:1:3::1")).not.toBe(sourceKey("2001:db8:1:2::1"));
    expect(sourceKey("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(sourceKey(undefined)).toBe("unknown");
    // Rotating source addresses inside one /64 shares the concurrent cap.
    expect(relay["admitVisitor"](fake("2001:db8:1:2::1"))).toBe(true);
    expect(relay["admitVisitor"](fake("2001:db8:1:2::2"))).toBe(true);
    expect(relay["admitVisitor"](fake("2001:db8:1:2::3"))).toBe(false);
    expect(relay["admitVisitor"](fake("2001:db8:1:3::1"))).toBe(true);
    // At the bucket cap a first-seen address evicts the oldest bucket instead of being refused.
    for (let index = 0; index < 10_000; index++)
      if (!relay["admitVisitor"](fake(address(index)))) throw new Error(`refused ${index}`);
    expect(relay["visitorBuckets"].size).toBe(10_000);
    expect(relay["admitVisitor"](fake("2001:feed:1:1::1"))).toBe(true);
    expect(relay["visitorBuckets"].size).toBe(10_000);
  } finally {
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

function openTls(port: number, servername: string): Promise<NodeTls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port,
      servername,
      rejectUnauthorized: false,
    });
    socket.once("secureConnect", () => resolve(socket));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed before handshake")));
  });
}
it("routes public names under the public domain only, keeps owner headroom, caps visitors per IP, and blocks a label live", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-public-"));
  const relayCert = testCertificate(directory, "relay.test");
  const envCert = testCertificate(directory, "*.relay.test", "env", ["*.usercontent.test"]);
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  expect(
    () =>
      new RelayServer({
        relayHost: "relay.test",
        state,
        publicDomain: "usercontent.test",
        getSecureContext: async () => NodeTls.createSecureContext(relayCert),
      }),
  ).toThrow("public hosts");
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    publicHosts: true,
    publicDomain: "usercontent.test",
    deployOrigins: ["https://deploy.example.org"],
    // 6 streams, 3 kept for the owner; at most 2 open connections per visitor IP.
    maxStreams: 6,
    visitorLimits: { concurrent: 2 },
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(relayCert),
  });
  const app = NodeHttp.createServer((req, res) => res.end(`${req.headers.host}${req.url}`));
  const names: string[] = [];
  const certificates: string[] = [];
  const sockets: NodeTls.TLSSocket[] = [];
  let client: RelayTunnelClient | undefined;
  try {
    const ports = await relay.start();
    const keys = generateEnvironmentKeyPair();
    state.enroll(state.issueToken(), keys.publicKey, "abcdef");
    const challenges = new HttpChallengeStore();
    challenges.set("docs-abcdef.usercontent.test", "name-token", "name-proof");
    client = new RelayTunnelClient({
      relayUrl: `https://relay.test:${ports.tlsPort}`,
      slug: "abcdef",
      privateKey: keys.privateKey,
      challenges,
      maxStreams: 6,
      webSocketOptions: { rejectUnauthorized: false, lookup },
      allowLabel: (label) => {
        if ("name" in label) names.push(label.name);
        return "name" in label && label.name === "docs";
      },
      getSecureContext: async (hostname) => {
        certificates.push(hostname);
        return NodeTls.createSecureContext(envCert);
      },
      onSecureConnection: (socket) => app.emit("connection", socket),
    });
    const connected = NodeEvents.EventEmitter.once(client, "connected");
    client.start();
    expect((await connected)[0]).toEqual({
      features: ["public-hosts"],
      deployOrigins: ["https://deploy.example.org"],
      publicDomain: "usercontent.test",
    });
    const reply = await httpsRequest({
      hostname: "docs-abcdef.usercontent.test",
      port: ports.tlsPort,
      path: "/a",
    });
    expect(reply.body).toBe(`docs-abcdef.usercontent.test:${ports.tlsPort}/a`);
    expect(
      await plainRequest(
        ports.httpPort,
        "docs-abcdef.usercontent.test",
        "/.well-known/acme-challenge/name-token",
      ),
    ).toMatchObject({ status: 200, body: "name-proof" });
    // With a public domain, names never live under the relay host, and the environment's own
    // host and ports never live under the public domain.
    for (const hostname of [
      "docs-abcdef.relay.test",
      "abcdef.usercontent.test",
      "3000-abcdef.usercontent.test",
      "0-abcdef.usercontent.test",
      "docs--x-abcdef.usercontent.test",
    ])
      await expect(httpsRequest({ hostname, port: ports.tlsPort, path: "/" })).rejects.toThrow();
    // An unknown name reaches the environment's allowLabel but never asks for a certificate.
    await expect(
      httpsRequest({ hostname: "nope-abcdef.usercontent.test", port: ports.tlsPort, path: "/" }),
    ).rejects.toThrow();
    expect(names).toContain("nope");
    expect(certificates).not.toContain("nope-abcdef.usercontent.test");

    // Per-IP cap: the third concurrent visitor connection from one IP is refused.
    const visitors = [
      await openTls(ports.tlsPort, "docs-abcdef.usercontent.test"),
      await openTls(ports.tlsPort, "docs-abcdef.usercontent.test"),
    ];
    sockets.push(...visitors);
    await expect(openTls(ports.tlsPort, "docs-abcdef.usercontent.test")).rejects.toThrow();

    // Block cuts the label's live connections and refuses new ones, without touching the env.
    const closed = visitors.map((socket) => NodeEvents.EventEmitter.once(socket, "close"));
    expect(relay.block("docs-abcdef")).toBe(true);
    await Promise.all(closed);
    await expect(
      httpsRequest({ hostname: "docs-abcdef.usercontent.test", port: ports.tlsPort, path: "/" }),
    ).rejects.toThrow();
    expect(
      (await httpsRequest({ hostname: "abcdef.relay.test", port: ports.tlsPort, path: "/" })).body,
    ).toBe(`abcdef.relay.test:${ports.tlsPort}/`);
    expect(state.blockedLabels()).toEqual(["docs-abcdef"]);
    expect(() => state.block("not a label")).toThrow();
    expect(state.unblock("docs-abcdef")).toBe(true);
    await expect.poll(() => relay["bridged"].size).toBe(0);

    // Headroom: one owner and two visitors fill the visitor share (6 - 3). Visitors stop there
    // while the owner's host still connects, up to the same share per source address, so one
    // address cannot take every stream.
    const owner = await openTls(ports.tlsPort, "abcdef.relay.test");
    sockets.push(owner);
    sockets.push(await openTls(ports.tlsPort, "docs-abcdef.usercontent.test"));
    sockets.push(await openTls(ports.tlsPort, "docs-abcdef.usercontent.test"));
    await expect(openTls(ports.tlsPort, "docs-abcdef.usercontent.test")).rejects.toThrow();
    const mux = relay["tunnels"].get("abcdef")?.mux;
    expect(mux?.streamCount).toBe(3);
    sockets.push(await openTls(ports.tlsPort, "abcdef.relay.test"));
    sockets.push(await openTls(ports.tlsPort, "abcdef.relay.test"));
    await expect(openTls(ports.tlsPort, "abcdef.relay.test")).rejects.toThrow();
    expect(mux?.streamCount).toBe(5);
    expect(owner.destroyed).toBe(false);
    owner.destroy();
    await expect.poll(() => mux?.streamCount).toBe(4);
    sockets.push(await openTls(ports.tlsPort, "abcdef.relay.test"));
    expect(mux?.streamCount).toBe(5);
  } finally {
    for (const socket of sockets) socket.destroy();
    client?.stop();
    app.closeAllConnections();
    app.close();
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("reaps visitor streams the environment never answers and keeps answered quiet ones", async () => {
  await using fixture = await startRelay({
    publicHosts: true,
    maxStreams: 6,
    visitorIdleTimeoutMs: 300,
  });
  const { relay, state, tlsPort, envCert } = fixture;
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(), keys.publicKey, "abcdef");
  const client = fixture.tunnel(keys.privateKey, {
    maxStreams: 6,
    allowLabel: () => true,
    getSecureContext: (hostname) =>
      hostname.startsWith("pending-")
        ? new Promise(() => {})
        : Promise.resolve(NodeTls.createSecureContext(envCert)),
  });
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;
  const answered = await openTls(tlsPort, "docs-abcdef.relay.test");
  const mux = relay["tunnels"].get("abcdef")?.mux;
  // Opened after the answered one, so its reaping proves the answered one outlived the timeout.
  await expect(openTls(tlsPort, "pending-abcdef.relay.test")).rejects.toThrow();
  await expect.poll(() => mux?.streamCount).toBe(1);
  expect(answered.destroyed).toBe(false);
  answered.destroy();
});

/** A PROXY protocol v2 header for a TCP client at `address`, as HAProxy's send-proxy-v2 writes it. */
function proxyHeader(address: string): Buffer {
  const v4 = NodeNet.isIPv4(address);
  const addresses = v4
    ? Buffer.from([...address.split(".").map(Number), 127, 0, 0, 1])
    : Buffer.concat([
        ...address.split(":").map((group) => Buffer.from(group.padStart(4, "0"), "hex")),
        Buffer.alloc(16),
      ]);
  const body = Buffer.concat([addresses, Buffer.from([0x9c, 0x40, 0x01, 0xbb])]);
  const head = Buffer.from("0d0a0d0a000d0a515549540a210000", "hex");
  head[13] = v4 ? 0x11 : 0x21;
  return Buffer.concat([head, Buffer.from([body.length]), body]);
}
async function openRouted(
  port: number,
  servername: string,
  header: Buffer,
): Promise<NodeTls.TLSSocket> {
  const raw = NodeNet.connect({ host: "127.0.0.1", port });
  raw.setNoDelay(true);
  raw.on("error", () => {});
  const closed = NodeEvents.EventEmitter.once(raw, "close").then(() => {
    throw new Error("closed before handshake");
  });
  closed.catch(() => {});
  // The header can arrive in pieces and share a segment with the ClientHello.
  raw.write(header.subarray(0, 7));
  raw.write(header.subarray(7));
  const socket = NodeTls.connect({ socket: raw, servername, rejectUnauthorized: false });
  socket.on("error", () => {});
  await Promise.race([NodeEvents.EventEmitter.once(socket, "secureConnect"), closed]);
  return socket;
}
it("reads client addresses only from a configured router's PROXY protocol header", async () => {
  await using fixture = await startRelay({ proxyProtocolFrom: ["127.0.0.0/8"] });
  const { state, tlsPort } = fixture;
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(), keys.publicKey, "abcdef");
  const post = async (address: string): Promise<string> => {
    const socket = await openRouted(tlsPort, "relay.test", proxyHeader(address));
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.write("POST /_hhh/enroll HTTP/1.1\r\nHost: relay.test\r\nContent-Length: 2\r\n\r\n{}");
    await NodeEvents.EventEmitter.once(socket, "end");
    return Buffer.concat(chunks).toString().slice(9, 12);
  };
  for (let attempt = 0; attempt < 10; attempt++) expect(await post("203.0.113.7")).toBe("400");
  expect(await post("203.0.113.7")).toBe("429");
  expect(await post("203.0.113.8")).toBe("400");
  // The router must identify every client; a bare TLS or HTTP connection from it is refused.
  await expect(openTls(tlsPort, "relay.test")).rejects.toThrow();
  await expect(plainRequest(fixture.httpPort, "relay.test", "/")).rejects.toThrow();

  // The environment sees the client's address, and a relay without the option ignores routers.
  await using direct = await startRelay();
  await expect(
    openRouted(direct.tlsPort, "relay.test", proxyHeader("203.0.113.7")),
  ).rejects.toThrow();
  const relay = fixture.relay;
  const seen: Array<string | undefined> = [];
  const mux = new NodeEvents.EventEmitter() as unknown as StreamMultiplexer;
  Object.assign(mux, {
    maxStreams: 8,
    streamCount: 0,
    open: (metadata: StreamLabel) => {
      seen.push(metadata.remoteAddr);
      throw new Error("not opened in this test");
    },
    close: () => {},
  });
  relay["tunnels"].set("abcdef", {
    ws: undefined as never,
    mux,
    environment: state.get("abcdef")!,
    acceptsAccountPair: false,
    publicKey: keys.publicKey,
  });
  await expect(
    openRouted(tlsPort, "abcdef.relay.test", proxyHeader("203.0.113.9")),
  ).rejects.toThrow();
  await expect(
    openRouted(tlsPort, "abcdef.relay.test", proxyHeader("2001:db8:0:0:0:0:0:9")),
  ).rejects.toThrow();
  expect(seen).toEqual(["203.0.113.9", "2001:db8::9"]);
  expect(() => new RelayServer({ ...relay["options"], proxyProtocolFrom: ["router"] })).toThrow(
    "router address",
  );
});

it("spends the attempt budget only on tunnels that fail to authenticate", async () => {
  await using fixture = await startRelay();
  const { state } = fixture;
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(), keys.publicKey, "abcdef");
  const connect = async (privateKey: string): Promise<string> => {
    const client = fixture.tunnel(privateKey);
    const outcome = new Promise<string>((resolve) => {
      client.once("connected", () => resolve("connected"));
      client.once("connectionError", (error: Error) => resolve(error.message));
    });
    client.start();
    const result = await outcome;
    client.stop();
    return result;
  };
  for (let attempt = 0; attempt < 12; attempt++)
    expect(await connect(keys.privateKey)).toBe("connected");
  const wrong = generateEnvironmentKeyPair().privateKey;
  for (let attempt = 0; attempt < 10; attempt++)
    expect(await connect(wrong)).toContain("Authentication rejected");
  expect(await connect(wrong)).toContain("429");
});

it("holds only the received bytes of an unfinished message before authentication", async () => {
  await using fixture = await startRelay();
  const frame = (first: number, payload: Buffer) =>
    Buffer.concat([Buffer.from([first, 0x80 | payload.length, 0, 0, 0, 0]), payload]);
  const filler = Buffer.concat(Array<Buffer>(120).fill(frame(0x8a, Buffer.alloc(125))));
  NodeV8.setFlagsFromString("--expose-gc");
  const collect: () => void = NodeVM.runInNewContext("gc");
  const buffered = () => {
    collect();
    return process.memoryUsage().arrayBuffers;
  };
  const ws = new WebSocket(`wss://relay.test:${fixture.tlsPort}/_hhh/tunnel`, {
    rejectUnauthorized: false,
    lookup,
  });
  let socket: NodeNet.Socket | undefined;
  ws.once("upgrade", (response) => {
    socket = response.socket;
  });
  await NodeEvents.EventEmitter.once(ws, "message");
  const before = buffered();
  for (let index = 0; index < 1000; index++) {
    const fragment = frame(index === 0 ? 0x01 : 0x00, Buffer.from("a"));
    if (!socket!.write(Buffer.concat([fragment, filler])))
      await NodeEvents.EventEmitter.once(socket!, "drain");
  }
  // The relay answers a ping in order, so its reply proves every fragment was read.
  const answered = NodeEvents.EventEmitter.once(ws, "pong");
  ws.ping();
  await answered;
  expect(buffered() - before).toBeLessThan(4 * 1024 * 1024);
  ws.terminate();
});

it("ends an unfinished request at its deadline and leaves tunnels open", async () => {
  await using fixture = await startRelay({ controlTimeoutMs: 300 });
  const { relay, state, tlsPort } = fixture;
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(), keys.publicKey, "abcdef");
  const client = fixture.tunnel(keys.privateKey);
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;
  const unfinished = await openTls(tlsPort, "relay.test");
  unfinished.resume();
  const closed = NodeEvents.EventEmitter.once(unfinished, "close");
  unfinished.write("GET / HTTP/1.1\r\nHost: relay.test\r\n");
  await closed;
  expect(relay["tunnels"].size).toBe(1);
  expect(client.relayInfo).toBeDefined();
});

it("closes a plain HTTP connection its client leaves open after the reply", async () => {
  await using fixture = await startRelay({ controlTimeoutMs: 300 });
  const client = NodeNet.connect({
    host: "127.0.0.1",
    port: fixture.httpPort,
    allowHalfOpen: true,
  });
  client.on("error", () => {});
  client.write("GET / HTTP/1.1\r\nHost: relay.test\r\n\r\n");
  const [reply] = (await NodeEvents.EventEmitter.once(client, "data")) as [Buffer];
  expect(reply.toString()).toContain("308 Permanent Redirect");
  const [socket] = fixture.relay["sockets"];
  if (!socket) throw new Error("The relay closed before its deadline");
  await NodeEvents.EventEmitter.once(socket, "close");
  client.destroy();
});

it("keeps tunnels up while another process holds the state file's write lock", async () => {
  await using fixture = await startRelay();
  const { relay, state, statePath } = fixture;
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(), keys.publicKey, "abcdef");
  const client = fixture.tunnel(keys.privateKey);
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;
  using _error = vi.spyOn(console, "error").mockImplementation(() => {});
  const other = new NodeSqlite.DatabaseSync(statePath);
  try {
    other.exec("BEGIN IMMEDIATE");
    relay["purgedAt"] = 0;
    expect(() => relay.refreshRevocations()).not.toThrow();
    expect(relay["tunnels"].size).toBe(1);
    // An unreadable revocation list must not keep a possibly revoked tunnel open.
    const disconnected = NodeEvents.EventEmitter.once(client, "disconnected");
    using _get = vi.spyOn(state, "get").mockImplementation(() => {
      throw new Error("unreadable");
    });
    expect(() => relay.refreshRevocations()).not.toThrow();
    await disconnected;
  } finally {
    other.close();
  }
});

it("queues a bounded number of password hashes and rechecks the account after hashing", async () => {
  await using fixture = await startRelay();
  const { state } = fixture;
  await state.addUser("alice", ACCOUNT_PASSWORD);
  const { publicKey } = generateEnvironmentKeyPair();
  const attempts = Array.from({ length: 20 }, () =>
    state.enrollForUser({ username: "nobody", password: ACCOUNT_PASSWORD, publicKey }),
  );
  const reasons = (await Promise.allSettled(attempts)).map((result) =>
    result.status === "rejected" ? result.reason : undefined,
  );
  expect(reasons.filter((reason) => reason instanceof RelayBusyError)).toHaveLength(2);
  expect(reasons.filter((reason) => reason instanceof InvalidCredentialsError)).toHaveLength(18);
  const racing = state.enrollForUser({ username: "alice", password: ACCOUNT_PASSWORD, publicKey });
  state.removeUser("alice");
  await expect(racing).rejects.toThrow(InvalidCredentialsError);
  expect(state.list()).toEqual([]);
});

it("links with an account, keeps one slug per key, and refuses another user's slug or key", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-account-"));
  const fixture = testCertificate(directory, "relay.test");
  const dbPath = NodePath.join(directory, "state.sqlite");
  const state = new RelayState(dbPath);
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(fixture),
  });
  try {
    await state.addUser("alice", ACCOUNT_PASSWORD);
    const ports = await relay.start();
    const aliceKey = generateEnvironmentKeyPair();
    const aliceSecondKey = generateEnvironmentKeyPair();
    const bobKey = generateEnvironmentKeyPair();
    const credentials = (username: string, password = ACCOUNT_PASSWORD) => ({
      username,
      password,
      publicKey: aliceKey.publicKey,
    });
    const first = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      ...credentials("alice"),
      desiredSlug: "abcdef",
    });
    expect(first.status).toBe(201);
    expect(JSON.parse(first.body)).toEqual({ slug: "abcdef", relayHost: "relay.test" });
    expect(state.get("abcdef")?.userId).toBe("alice");
    // Re-linking the same key keeps the slug even when another one is asked for.
    const relink = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      ...credentials("alice"),
      desiredSlug: "ghijkl",
    });
    expect(relink.status).toBe(201);
    expect(JSON.parse(relink.body).slug).toBe("abcdef");
    const config = await authRequest(ports.tlsPort, "/_hhh/auth/config");
    expect(config.status).toBe(200);
    expect(JSON.parse(config.body)).toEqual({ signup: false, password: true });
    // A wrong password and an unknown user are indistinguishable.
    const wrongPassword = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      ...credentials("alice", "wrong horse battery"),
    });
    const unknownUser = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      ...credentials("mallory"),
    });
    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(unknownUser.body).toBe(wrongPassword.body);
    await state.addUser("bob", ACCOUNT_PASSWORD);
    const stolenSlug = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      username: "bob",
      password: ACCOUNT_PASSWORD,
      publicKey: bobKey.publicKey,
      desiredSlug: "abcdef",
    });
    expect(stolenSlug.status).toBe(409);
    // Refusals past the per-IP auth budget are checked at the state layer; HTTP auth is capped.
    await expect(
      state.enrollForUser({
        username: "bob",
        password: ACCOUNT_PASSWORD,
        publicKey: aliceKey.publicKey,
        desiredSlug: "bobbob",
      }),
    ).rejects.toThrow(LinkConflictError);
    await expect(
      state.enrollForUser({
        username: "alice",
        password: ACCOUNT_PASSWORD,
        publicKey: aliceSecondKey.publicKey,
        desiredSlug: "abcdef",
      }),
    ).rejects.toThrow(LinkConflictError);
    // The token path is untouched for agents and CI.
    const tokenEnrollment = await httpsRequest(
      { hostname: "relay.test", port: ports.tlsPort, path: "/_hhh/enroll", method: "POST" },
      JSON.stringify({
        token: state.issueToken(),
        publicKey: generateEnvironmentKeyPair().publicKey,
        desiredSlug: "tokent",
      }),
    );
    expect(tokenEnrollment.status).toBe(201);
    const second = await state.enrollForUser({
      ...credentials("alice"),
      publicKey: aliceSecondKey.publicKey,
      desiredSlug: "second",
    });
    const bob = await state.enrollForUser({
      ...credentials("bob"),
      publicKey: bobKey.publicKey,
      desiredSlug: "bobbob",
    });
    expect(state.peersFor(second)).toEqual(["abcdef"]);
    expect(state.peersFor(bob)).toEqual([]);
    expect(state.peersFor({ ...second, userId: null })).toEqual([]);
    expect((await NodeFSP.readFile(dbPath)).includes(Buffer.from(ACCOUNT_PASSWORD))).toBe(false);
  } finally {
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("hides auth endpoints until configured and rate limits account attempts per IP", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-auth-"));
  const fixture = testCertificate(directory, "relay.test");
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(fixture),
  });
  try {
    const ports = await relay.start();
    const keys = generateEnvironmentKeyPair();
    const attempt = (password: string) =>
      authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
        username: "alice",
        password,
        publicKey: keys.publicKey,
      });
    expect((await authRequest(ports.tlsPort, "/_hhh/auth/config")).status).toBe(404);
    const landing = () =>
      httpsRequest({
        hostname: "relay.test",
        port: ports.tlsPort,
        path: "/?from=setup",
        headers: { accept: "text/html, */*" },
      });
    const before = await landing();
    expect(before.headers["content-type"]).toContain("text/html");
    expect(before.headers["cache-control"]).toBe("no-store");
    expect(before.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(before.body).toContain("no accounts yet");
    expect(before.body).not.toContain('action="/portal/login"');
    expect(before.body).toContain('href="/portal/operator"');
    expect(before.body).not.toContain("from=setup");
    expect((await attempt("whatever password")).status).toBe(404);
    expect(
      (
        await authRequest(ports.tlsPort, "/_hhh/auth/register", {
          username: "alice",
          password: ACCOUNT_PASSWORD,
        })
      ).status,
    ).toBe(404);
    await state.addUser("alice", ACCOUNT_PASSWORD);
    const after = await landing();
    expect(after.body).toContain('action="/portal/login"');
    expect(after.body).toContain("Relay reachable");
    expect(after.body).not.toContain("alice");
    expect(after.body).not.toContain(ACCOUNT_PASSWORD);
    const config = await authRequest(ports.tlsPort, "/_hhh/auth/config");
    expect(config.status).toBe(200);
    expect(JSON.parse(config.body)).toEqual({ signup: false, password: true });
    for (let tries = 0; tries < 5; tries++)
      expect((await attempt("wrong horse battery")).status).toBe(401);
    expect((await attempt("wrong horse battery")).status).toBe(429);
  } finally {
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("registers accounts only with signup on, enforces a 12 character password, and does not reveal names", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-signup-"));
  const fixture = testCertificate(directory, "relay.test");
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    allowSignup: true,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(fixture),
  });
  try {
    const ports = await relay.start();
    const config = await authRequest(ports.tlsPort, "/_hhh/auth/config");
    expect(JSON.parse(config.body)).toEqual({ signup: true, password: true });
    const register = (username: string, password: string) =>
      authRequest(ports.tlsPort, "/_hhh/auth/register", { username, password });
    expect((await register("carol", "short pass1")).status).toBe(400);
    expect((await register("carol", "twelve chars")).status).toBe(201);
    expect(state.listUsers().map((user) => user.username)).toEqual(["carol"]);
    // Re-registering an existing name answers like a new one and leaves the account alone.
    expect((await register("carol", "other pass 12+")).status).toBe(201);
    expect((await register("dave", "twelve chars")).status).toBe(201);
    const keys = generateEnvironmentKeyPair();
    const enrolled = await authRequest(ports.tlsPort, "/_hhh/auth/enroll", {
      username: "carol",
      password: "twelve chars",
      publicKey: keys.publicKey,
    });
    expect(enrolled.status).toBe(201);
    // The fifth attempt above used the last auth token; the next is capped.
    expect((await register("erin", "twelve chars")).status).toBe(429);
  } finally {
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

async function accountTunnel(
  fixture: Awaited<ReturnType<typeof startRelay>>,
  owner: string | undefined,
  slug: string,
  options: Partial<RelayTunnelClientOptions> = {},
) {
  const keys = generateEnvironmentKeyPair();
  fixture.state.enroll(fixture.state.issueToken(60_000, owner), keys.publicKey, slug);
  const client = fixture.tunnel(keys.privateKey, { slug, ...options });
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;
  return client;
}

it("refreshes the account directory without reconnecting or exposing another account's peers", async () => {
  await using fixture = await startRelay();
  const { state, relay } = fixture;
  await state.addUser("alice", ACCOUNT_PASSWORD);
  await state.addUser("bob", ACCOUNT_PASSWORD);
  const source = await accountTunnel(fixture, "alice", "source");
  const disconnected = vi.fn();
  source.on("disconnected", disconnected);
  expect(source.relayInfo).toMatchObject({ peers: [], onlinePeers: [], pairablePeers: [] });
  await accountTunnel(fixture, "bob", "others", { onAccountPair: async () => "OTHER" });
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(60_000, "alice"), keys.publicKey, "target");
  const check = async (peers: string[], onlinePeers: string[], pairablePeers: string[]) => {
    relay.refreshRevocations();
    await expect.poll(() => source.relayInfo).toMatchObject({ peers, onlinePeers, pairablePeers });
  };
  await check(["target"], [], []);
  const target = fixture.tunnel(keys.privateKey, {
    slug: "target",
    onAccountPair: async () => "OK",
  });
  const connected = NodeEvents.EventEmitter.once(target, "connected");
  target.start();
  await connected;
  await check(["target"], ["target"], ["target"]);
  expect(target.relayInfo).toMatchObject({
    peers: ["source"],
    onlinePeers: ["source"],
    pairablePeers: [],
  });
  target.stop();
  await expect.poll(() => relay.canPairMachine("target")).toBe(false);
  await check(["target"], [], []);
  state.revoke("target");
  await check([], [], []);
  expect(disconnected).not.toHaveBeenCalled();
});

it("pairs only through active tunnels on the same account and distinguishes portal and peer requests", async () => {
  await using fixture = await startRelay();
  const { state, relay } = fixture;
  await state.addUser("alice", ACCOUNT_PASSWORD);
  await state.addUser("bob", ACCOUNT_PASSWORD);
  const account = (await state.signInAccount("alice", ACCOUNT_PASSWORD))!;
  const other = (await state.signInAccount("bob", ACCOUNT_PASSWORD))!;
  const operator = state.signInOperator(state.issueOperatorCode())!;
  const onAccountPair = vi.fn(async (expected: string | null) =>
    expected === null ? "PORTAL" : expected === "env-1" ? "PEER" : null,
  );
  const target = await accountTunnel(fixture, "alice", "target", { onAccountPair });
  const client = await accountTunnel(fixture, "alice", "source");
  const outsider = await accountTunnel(fixture, "bob", "others");
  const unowned = await accountTunnel(fixture, undefined, "nokeys", { onAccountPair });
  expect(client.relayInfo).toMatchObject({ accountPairing: true, accountName: "alice" });
  expect(unowned.relayInfo?.accountPairing).toBeUndefined();
  expect(unowned.relayInfo?.accountName).toBeUndefined();
  expect(relay.canPairMachine("target")).toBe(true);
  expect(relay.canPairMachine("source")).toBe(false);
  expect(relay.canPairMachine("nokeys")).toBe(false);
  expect(await relay.pairPortalMachine(operator, "target")).toBeNull();
  expect(await relay.pairPortalMachine(other, "target")).toBeNull();
  expect(await outsider.requestAccountPair("target", "env-1")).toBeNull();
  expect(await unowned.requestAccountPair("target", "env-1")).toBeNull();
  expect(await client.requestAccountPair("nokeys", "env-1")).toBeNull();
  expect(await target.requestAccountPair("source", "env-2")).toBeNull();
  expect(await target.requestAccountPair("target", "env-1")).toBeNull();
  expect(onAccountPair).not.toHaveBeenCalled();
  expect(await client.requestAccountPair("target", "env-2")).toBeNull();
  expect(await client.requestAccountPair("target", "env-1")).toBe("PEER");
  expect(await relay.pairPortalMachine(account, "target")).toBe("PORTAL");
  expect(onAccountPair.mock.calls).toEqual([["env-2"], ["env-1"], [null]]);
  state.revoke("target");
  expect(relay.canPairMachine("target")).toBe(false);
  expect(await client.requestAccountPair("target", "env-1")).toBeNull();
  expect(onAccountPair).toHaveBeenCalledTimes(3);
});

it("discards a pairing result after the requesting session or peer is revoked", async () => {
  await using fixture = await startRelay();
  const { state, relay } = fixture;
  await state.addUser("alice", ACCOUNT_PASSWORD);
  const account = (await state.signInAccount("alice", ACCOUNT_PASSWORD))!;
  await accountTunnel(fixture, "alice", "target", {
    onAccountPair: async (expected) => {
      if (expected === null) state.signOut(account);
      else state.revoke("source");
      return "STALE";
    },
  });
  const client = await accountTunnel(fixture, "alice", "source");
  expect(await relay.pairPortalMachine(account, "target")).toBeNull();
  expect(await client.requestAccountPair("target", "env-1")).toBeNull();
});

it("bounds pairing attempts on a target across portal requests", async () => {
  await using fixture = await startRelay();
  const { state, relay } = fixture;
  await state.addUser("alice", ACCOUNT_PASSWORD);
  const account = (await state.signInAccount("alice", ACCOUNT_PASSWORD))!;
  const onAccountPair = vi.fn(async () => "PAIRED");
  await accountTunnel(fixture, "alice", "target", { onAccountPair });
  for (let index = 0; index < 6; index++) {
    expect(await relay.pairPortalMachine(account, "target")).toBe("PAIRED");
  }
  expect(await relay.pairPortalMachine(account, "target")).toBeNull();
  expect(onAccountPair).toHaveBeenCalledTimes(6);
});

it("removes an account's environments so their live tunnels close", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-remove-"));
  const fixture = testCertificate(directory, "relay.test");
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    tlsPort: 0,
    httpPort: 0,
    getSecureContext: async () => NodeTls.createSecureContext(fixture),
  });
  const app = NodeHttp.createServer((_req, res) => res.end("environment"));
  let client: RelayTunnelClient | undefined;
  try {
    await state.addUser("alice", ACCOUNT_PASSWORD);
    const keys = generateEnvironmentKeyPair();
    const env = await state.enrollForUser({
      username: "alice",
      password: ACCOUNT_PASSWORD,
      publicKey: keys.publicKey,
      desiredSlug: "abcdef",
    });
    expect(env.slug).toBe("abcdef");
    const ports = await relay.start();
    client = new RelayTunnelClient({
      relayUrl: `https://relay.test:${ports.tlsPort}`,
      slug: "abcdef",
      privateKey: keys.privateKey,
      challenges: new HttpChallengeStore(),
      webSocketOptions: { rejectUnauthorized: false, lookup },
      allowLabel: () => false,
      getSecureContext: async () => NodeTls.createSecureContext(fixture),
      onSecureConnection: (socket) => app.emit("connection", socket),
    });
    const connected = NodeEvents.EventEmitter.once(client, "connected");
    client.start();
    await connected;
    const disconnected = NodeEvents.EventEmitter.once(client, "disconnected");
    expect(state.removeUser("alice")).toEqual({ removed: true, revoked: ["abcdef"] });
    await disconnected;
    expect(state.get("abcdef")).toBeUndefined();
    expect(state.listUsers()).toEqual([]);
  } finally {
    client?.stop();
    app.closeAllConnections();
    app.close();
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("migrates a pre-account state file and keeps its token-enrolled environments", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-migrate-"));
  const path = NodePath.join(directory, "state.sqlite");
  const old = new NodeSqlite.DatabaseSync(path);
  try {
    old.exec(`CREATE TABLE environments (slug TEXT PRIMARY KEY, publicKey TEXT NOT NULL, createdAt INTEGER NOT NULL);
      CREATE TABLE tokens (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL);
      CREATE TABLE blocked_labels (label TEXT PRIMARY KEY, createdAt INTEGER NOT NULL);`);
    old.prepare("INSERT INTO environments VALUES (?, ?, ?)").run("abcdef", "old-key", 1);
    old
      .prepare("INSERT INTO tokens VALUES (?, ?)")
      .run(NodeCrypto.createHash("sha256").update("legacy").digest("hex"), Number.MAX_SAFE_INTEGER);
  } finally {
    old.close();
  }
  const state = new RelayState(path);
  try {
    expect(state.enroll("legacy", generateEnvironmentKeyPair().publicKey).userId).toBeNull();
    expect(state.get("abcdef")).toMatchObject({
      slug: "abcdef",
      publicKey: "old-key",
      userId: null,
    });
    await state.addUser("alice", ACCOUNT_PASSWORD);
    expect(state.listUsers()).toHaveLength(1);
  } finally {
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("uses the direct peer address when no reverse proxy is trusted", () =>
  exerciseReverseProxy([], "127.0.0.1"));
it("routes control, HTTP, and WebSocket traffic behind a trusted TLS-terminating reverse proxy", () =>
  exerciseReverseProxy(["127.0.0.1"], "203.0.113.42"));

async function exerciseReverseProxy(trustedProxies: string[], expectedAddress: string) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hhh-relay-proxy-"));
  const state = new RelayState(NodePath.join(directory, "state.sqlite"));
  const proxyCert = testCertificate(directory, "relay.test", "relay-proxy", ["*.relay.test"]);
  const relay = new RelayServer({
    relayHost: "relay.test",
    state,
    bindHost: "127.0.0.1",
    httpPort: 0,
    behindProxy: true,
    maxStreams: 2, // One owner stream per source. The open WebSocket below fills it.
    trustedProxies,
  });
  // The relay releases the per-source slot when its incoming socket closes. The app's
  // tunnel stream can close earlier, especially on Linux.
  const waitForOwnerSlot = () =>
    Promise.all(
      Array.from(relay["bridged"].keys(), (socket) =>
        NodeEvents.EventEmitter.once(socket, "close"),
      ),
    );
  const seen: Array<{
    encrypted: boolean;
    remoteAddress: string | undefined;
    proto: string | undefined;
  }> = [];
  const app = NodeHttp.createServer((req, res) => {
    seen.push({
      encrypted: "encrypted" in req.socket && req.socket.encrypted === true,
      remoteAddress: req.socket.remoteAddress,
      proto:
        typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"]
          : undefined,
    });
    if (req.url === "/too-many-hints") {
      const hint = "HTTP/1.1 103 Early Hints\r\nX-Hint: " + "x".repeat(4096) + "\r\n\r\n";
      req.socket.end(hint.repeat(17) + "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (req.url === "/ignores-close") {
      // An environment that keeps its side open whatever the relay asked for.
      req.socket.write(
        "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nKeep-Alive: timeout=60\r\nContent-Length: 2\r\n\r\nok",
      );
      return;
    }
    res.end(`proxied:${req.url}`);
  });
  const appWs = new WebSocketServer({ noServer: true });
  app.on("upgrade", (req, socket, head) => {
    appWs.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => ws.send(`echo:${data.toString()}`));
    });
  });

  let proxyServer: NodeHttps.Server | undefined;
  let client: RelayTunnelClient | undefined;
  let e2eClient: RelayTunnelClient | undefined;
  try {
    await state.addUser("alice", ACCOUNT_PASSWORD);
    const ports = await relay.start();
    expect(ports.tlsPort).toBe(0);
    expect(ports.httpPort).toBeGreaterThan(0);

    // Simulated NPMplus / Nginx TLS-terminating reverse proxy forwarding HTTP + WS to relay.
    proxyServer = NodeHttps.createServer(proxyCert, (req, res) => {
      const upstream = NodeHttp.request(
        {
          host: "127.0.0.1",
          port: ports.httpPort,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            "x-forwarded-for": `${req.headers["x-forwarded-for"] ? `${req.headers["x-forwarded-for"]}, ` : ""}203.0.113.42`,
          },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    });
    proxyServer.on("upgrade", (req, clientSocket, head) => {
      const upstream = NodeNet.connect({ host: "127.0.0.1", port: ports.httpPort }, () => {
        const lines = [
          `${req.method} ${req.url} HTTP/1.1`,
          ...Object.entries(req.headers).flatMap(([k, v]) =>
            v === undefined
              ? []
              : Array.isArray(v)
                ? v.map((item) => `${k}: ${item}`)
                : [`${k}: ${v}`],
          ),
          "X-Forwarded-For: 203.0.113.42",
        ];
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) upstream.write(head);
        clientSocket.pipe(upstream).pipe(clientSocket);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    proxyServer.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(proxyServer, "listening");
    const proxyAddress = proxyServer.address();
    if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Missing proxy port");
    const proxyPort = proxyAddress.port;

    const health = await httpsRequest({
      hostname: "relay.test",
      port: proxyPort,
      path: "/healthz",
    });
    expect(health.status).toBe(200);
    expect(health.body).toBe("ok\n");

    const landing = await httpsRequest({
      hostname: "relay.test",
      port: proxyPort,
      path: "/",
      headers: { accept: "text/html" },
    });
    expect(landing.body).toContain("Relay reachable");
    const setup = await httpsRequest(
      { hostname: "relay.test", port: proxyPort, path: "/_hhh/enroll", method: "POST" },
      JSON.stringify({
        token: state.issueToken(undefined, "alice"),
        publicKey: generateEnvironmentKeyPair().publicKey,
        desiredSlug: "linked",
      }),
    );
    expect(setup.status).toBe(201);
    expect(JSON.parse(setup.body)).toEqual({
      slug: "linked",
      relayHost: "relay.test",
      behindProxy: true,
    });
    expect(state.get("linked")?.userId).toBe("alice");
    const offline = await httpsRequest({
      hostname: "abcdef.relay.test",
      port: proxyPort,
      path: "/",
    });
    expect(offline.status).toBe(502);
    const navigation = {
      hostname: "abcdef.relay.test",
      port: proxyPort,
      path: "/?relayWorkspace=1&token=private-query",
      headers: {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "x-forwarded-host": "untrusted.example",
      },
    };
    const recovery = await httpsRequest(navigation);
    expect(recovery.status).toBe(200);
    expect(recovery.headers["cache-control"]).toBe("no-store");
    expect(recovery.headers["referrer-policy"]).toBe("no-referrer");
    expect(recovery.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(recovery.body).toContain('href="https://relay.test/portal"');
    expect(recovery.body).not.toMatch(/private-query|untrusted\.example|<script/);
    for (const overrides of [
      { hostname: "3000-abcdef.relay.test" },
      { path: "/api/auth/session" },
      { method: "POST" },
      { headers: { ...navigation.headers, "sec-fetch-dest": "iframe" } },
    ]) {
      await expect(httpsRequest({ ...navigation, ...overrides })).resolves.toMatchObject({
        status: 502,
        body: "",
      });
    }

    const keys = generateEnvironmentKeyPair();
    const enrolled = await httpsRequest(
      {
        hostname: "relay.test",
        port: proxyPort,
        path: "/_hhh/auth/enroll",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      JSON.stringify({
        username: "alice",
        password: ACCOUNT_PASSWORD,
        publicKey: keys.publicKey,
        desiredSlug: "abcdef",
      }),
    );
    expect(enrolled.status).toBe(201);
    expect(JSON.parse(enrolled.body)).toEqual({
      slug: "abcdef",
      relayHost: "relay.test",
      behindProxy: true,
    });

    client = new RelayTunnelClient({
      relayUrl: `https://relay.test:${proxyPort}`,
      slug: "abcdef",
      privateKey: keys.privateKey,
      challenges: new HttpChallengeStore(),
      allowBehindProxy: true,
      webSocketOptions: { rejectUnauthorized: false, lookup },
      getSecureContext: async () => {
        throw new Error("Should not request TLS cert in behind-proxy mode");
      },
      onSecureConnection: (socket) => app.emit("connection", socket),
    });
    const connected = NodeEvents.EventEmitter.once(client, "connected");
    client.start();
    await connected;
    expect(client.relayInfo?.features).toContain("behind-proxy");

    // Spoofed left X-Forwarded-For entry must not override the rightmost proxy-appended client IP.
    const reply = await httpsRequest({
      hostname: "abcdef.relay.test",
      port: proxyPort,
      path: "/hello?ok=1",
      headers: { "x-forwarded-for": "198.51.100.99" },
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe("proxied:/hello?ok=1");
    expect(seen).toEqual([{ encrypted: true, remoteAddress: expectedAddress, proto: "https" }]);
    await waitForOwnerSlot();
    await expect(httpsRequest(navigation)).resolves.toMatchObject({
      status: 200,
      body: `proxied:${navigation.path}`,
    });

    await waitForOwnerSlot();
    // A proxy that reuses its connections must not send another machine's request to this one.
    const reusing = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    const fromProxy = (host: string, path: string) =>
      new Promise<{ status: number | undefined; connection: string | undefined }>(
        (resolve, reject) => {
          NodeHttp.get(
            { host: "127.0.0.1", port: ports.httpPort, agent: reusing, path, headers: { host } },
            (res) => {
              res.resume();
              res.once("end", () =>
                resolve({ status: res.statusCode, connection: res.headers.connection }),
              );
            },
          ).once("error", reject);
        },
      );
    const answered = seen.length;
    expect(await fromProxy("abcdef.relay.test", "/ignores-close")).toEqual({
      status: 200,
      connection: "close",
    });
    expect(await fromProxy("other1.relay.test", "/for-another-machine")).toMatchObject({
      status: 502,
    });
    expect(seen).toHaveLength(answered + 1);
    await waitForOwnerSlot();
    await expect(fromProxy("abcdef.relay.test", "/too-many-hints")).rejects.toThrow();
    expect(seen).toHaveLength(answered + 2);
    reusing.destroy();
    await waitForOwnerSlot();

    // WebSocket upgrade over behind-proxy stream works end-to-end.
    const ws = new WebSocket(`wss://abcdef.relay.test:${proxyPort}/ws`, {
      rejectUnauthorized: false,
      lookup,
    });
    await NodeEvents.EventEmitter.once(ws, "open");
    const echo = NodeEvents.EventEmitter.once(ws, "message");
    ws.send("ping");
    const [message] = (await echo) as [Buffer];
    expect(message.toString()).toBe("echo:ping");
    await expect(httpsRequest({ ...navigation, path: "/api/auth/session" })).resolves.toMatchObject(
      {
        status: 503,
        body: "",
      },
    );
    const busy = await httpsRequest({ ...navigation, path: "/?relayWorkspace=1" });
    expect(busy.status).toBe(200);
    expect(busy.body).toContain('name="relayWorkspace" value="1"');
    ws.close();

    // Downgrade guard: an environment without allowBehindProxy refuses http-proxy streams.
    client.stop();
    e2eClient = new RelayTunnelClient({
      relayUrl: `https://relay.test:${proxyPort}`,
      slug: "abcdef",
      privateKey: keys.privateKey,
      challenges: new HttpChallengeStore(),
      webSocketOptions: { rejectUnauthorized: false, lookup },
      getSecureContext: async () => {
        throw new Error("No cert");
      },
      onSecureConnection: () => {
        throw new Error("E2E environment must refuse http-proxy streams");
      },
    });
    const e2eConnected = NodeEvents.EventEmitter.once(e2eClient, "connected");
    e2eClient.start();
    await e2eConnected;
    await expect(
      httpsRequest({ hostname: "abcdef.relay.test", port: proxyPort, path: "/blocked" }),
    ).resolves.toMatchObject({ status: 502 });
    // An already-open stream can still fail before returning any HTTP bytes.
    await expect(httpsRequest(navigation)).resolves.toMatchObject({
      status: 200,
      body: recovery.body,
    });
  } finally {
    client?.stop();
    e2eClient?.stop();
    appWs.close();
    app.closeAllConnections();
    app.close();
    proxyServer?.closeAllConnections();
    proxyServer?.close();
    await relay.close();
    state.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

it("accepts mixed-case and trailing-dot Host headers on control and HTTP-01 endpoints", async () => {
  await using fixture = await startRelay();
  const control = await httpsRequest({
    hostname: "relay.test",
    servername: "relay.test",
    port: fixture.tlsPort,
    path: "/healthz",
    headers: { host: "RELAY.TEST.:443" },
  });
  expect(control.status).toBe(200);
  expect(control.body.trim()).toBe("ok");

  const challenge = await plainRequest(
    fixture.httpPort,
    "RELAY.TEST.:80",
    "/.well-known/acme-challenge/check",
  );
  expect(challenge.status).toBe(404);
});

const portalRequest =
  (tlsPort: number) =>
  (cookie = "", action = "", fields: Record<string, string> = {}, origin = "https://relay.test") =>
    httpsRequest(
      {
        hostname: "relay.test",
        port: tlsPort,
        path: "/portal" + action,
        method: action ? "POST" : "GET",
        headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
      },
      action ? new URLSearchParams(fields).toString() : undefined,
    );

const operatorRequest =
  (tlsPort: number) => (method: string, path: string, token?: string, body?: unknown) =>
    httpsRequest(
      {
        hostname: "relay.test",
        port: tlsPort,
        path: `/_hhh/operator/${path}`,
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      body === undefined ? undefined : JSON.stringify(body),
    );

it("opens a trusted account machine after sign-in without sending its code in headers or on refresh", async () => {
  await using fixture = await startRelay();
  await fixture.state.addUser("alice", ACCOUNT_PASSWORD);
  await accountTunnel(fixture, "alice", "abcdef");
  const issue = vi.fn(async () => "ONCE");
  await accountTunnel(fixture, "alice", "target", { onAccountPair: issue });
  const portal = portalRequest(fixture.tlsPort);
  const login = await portal("", "/login", { username: "alice", password: ACCOUNT_PASSWORD });
  expect(login.body).toContain('href="https://target.relay.test/?relayWorkspace=1#token=ONCE"');
  expect(JSON.stringify(login.headers)).not.toContain("ONCE");
  expect(login.headers["cache-control"]).toBe("no-store");
  const cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
  const home = await httpsRequest({
    hostname: "relay.test",
    port: fixture.tlsPort,
    path: "/",
    headers: { accept: "text/html", cookie },
  });
  expect(home.body).toContain('href="https://target.relay.test/?relayWorkspace=1"');
  expect(
    (await portal(cookie, "/open", { slug: "target" }, "https://abcdef.relay.test")).status,
  ).toBe(403);
  expect(issue).toHaveBeenCalledTimes(1);
});
it("keeps portal sessions scoped to the account, even for a user named admin", async () => {
  await using fixture = await startRelay();
  const { state, tlsPort } = fixture;
  const portal = portalRequest(tlsPort);
  await state.addUser("admin", ACCOUNT_PASSWORD);
  await state.addUser("otherperson", ACCOUNT_PASSWORD);
  const keys = generateEnvironmentKeyPair();
  state.enroll(state.issueToken(undefined, "admin"), keys.publicKey, "abcdef");
  state.enroll(
    state.issueToken(undefined, "otherperson"),
    generateEnvironmentKeyPair().publicKey,
    "private1",
  );
  state.enroll(state.issueToken(), generateEnvironmentKeyPair().publicKey, "unowned1");
  const client = fixture.tunnel(keys.privateKey);
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;

  const landing = await portal();
  expect(landing.body).not.toMatch(/abcdef|private1|otherperson|unowned1/);
  expect((await portal("", "/revoke", { slug: "abcdef" })).status).toBe(403);
  const signedIn = await portal("", "/login", { username: "Admin", password: ACCOUNT_PASSWORD });
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers["set-cookie"]![0]!;
  expect(cookie).toMatch(/^__Host-p0relay=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict;/);
  const account = cookie.split(";")[0]!;
  const view = await portal(account);
  expect(view.headers["cache-control"]).toBe("no-store");
  expect(view.body).toContain('action="/portal/open"');
  expect((await portal(account, "/open", { slug: "private1" })).headers.location).toBe("/portal");
  expect((await portal(account, "/open", { slug: "abcdef" })).body).toContain(
    'href="https://abcdef.relay.test/?relayWorkspace=1"',
  );
  expect(view.body).not.toMatch(/private1|otherperson|unowned1|\/portal\/revoke/);
  const root = (sessionCookie: string) =>
    httpsRequest({
      hostname: "relay.test",
      port: tlsPort,
      path: "/",
      headers: { accept: "text/html", cookie: sessionCookie },
    });
  expect(signedIn.body).toContain('href="https://abcdef.relay.test/?relayWorkspace=1"');
  const home = await root(account);
  expect(home.headers.vary).toBe("Accept");
  expect(home.body).toBe(signedIn.body);
  expect((await root("")).body).toBe(landing.body);

  // A browser can resume its choice across portal sessions, but never across accounts.
  await accountTunnel(fixture, "admin", "zzdesk");
  const choice = await portal(account, "/open", { slug: "zzdesk" });
  const preference = choice.headers["set-cookie"]![0]!;
  expect(preference).toMatch(
    /^__Host-p0relay-machine=zzdesk; Path=\/; Secure; HttpOnly; SameSite=Strict;/,
  );
  const hint = preference.split(";")[0]!;
  const returning = await portal(hint, "/login", { username: "admin", password: ACCOUNT_PASSWORD });
  expect(returning.body).toContain('href="https://zzdesk.relay.test/?relayWorkspace=1"');
  expect((await root(`${account}; ${hint}`)).body).toBe(choice.body);
  const other = await state.signInAccount("otherperson", ACCOUNT_PASSWORD);
  expect((await root(`__Host-p0relay=${other}; ${hint}`)).body).not.toContain("zzdesk");
  expect(fixture.relay.revoke("zzdesk")).toBe(true);
  expect((await root(`${account}; ${hint}`)).body).toBe(home.body);
  const returningSession = returning.headers["set-cookie"]![0]!.split(";")[0]!;
  const logout = await portal(`${returningSession}; ${hint}`, "/logout");
  expect(logout.headers["set-cookie"]).toContainEqual(
    expect.stringMatching(/^__Host-p0relay-machine=; .*Max-Age=0$/),
  );

  const operatorGate = await httpsRequest({
    hostname: "relay.test",
    port: tlsPort,
    path: "/portal/operator",
    headers: { cookie: account },
  });
  expect(operatorGate.body).toContain('id="code"');
  expect(operatorGate.body).not.toMatch(/abcdef|private1|otherperson/);
  expect(view.body).not.toContain(keys.publicKey);
  expect((await portal(account, "/revoke", { slug: "abcdef" })).status).toBe(403);
  await state.setPassword("admin", "another private password");
  expect((await portal(account)).body).not.toContain("abcdef");

  const setup = state.issueToken();
  expect((await portal("", "/operator", { code: setup })).status).toBe(401);
  const code = state.issueOperatorCode();
  expect(() => state.enroll(code, keys.publicKey)).toThrow("Invalid or expired");
  const result = await portal("", "/operator", { code });
  expect(result.status).toBe(303);
  const operator = result.headers["set-cookie"]![0]!.split(";")[0]!;
  expect((await portal("", "/operator", { code })).status).toBe(401);
  const dashboard = await portal(operator);
  expect(dashboard.body).toContain("otherperson");
  expect(dashboard.body).toContain("unowned1");
  expect(dashboard.body).toContain("1 of 3 online");
  expect(dashboard.body).not.toContain(keys.publicKey);
  expect(dashboard.body).not.toContain(code);
  expect(dashboard.body).not.toContain(setup);
  expect(
    (await portal(operator, "/revoke", { slug: "abcdef" }, "https://private1.relay.test")).status,
  ).toBe(403);
  expect(state.get("abcdef")).toBeDefined();
  const disconnected = NodeEvents.EventEmitter.once(client, "disconnected");
  expect((await portal(operator, "/revoke", { slug: "abcdef" })).status).toBe(303);
  await disconnected;
  expect(state.get("abcdef")).toBeUndefined();
  expect(() => state.enroll(setup, generateEnvironmentKeyPair().publicKey, "abcdef")).toThrow(
    "reserved",
  );
  expect((await portal(operator, "/logout")).status).toBe(303);
  expect((await portal(operator)).body).not.toContain("private1");
  expect((await portal(operator, "/revoke", { slug: "private1" })).status).toBe(403);
});

it("expires operator codes and sessions at the relay even if a browser keeps the cookie", () => {
  const state = new RelayState(":memory:");
  try {
    using now = vi.spyOn(Date, "now").mockReturnValue(0);
    const code = state.issueOperatorCode();
    now.mockReturnValue(300_000);
    expect(state.signInOperator(code)).toBeUndefined();
    const session = state.signInOperator(state.issueOperatorCode())!;
    expect(state.portalSession(session)).toEqual({ role: "operator" });
    now.mockReturnValue(1_200_000);
    expect(state.portalSession(session)).toBeUndefined();
  } finally {
    state.close();
  }
});

it("supports CLI operator codes for updates and rejects ordinary account sessions", async () => {
  const update = { id: "one", state: "pending" as const, target: "1.3.0" };
  const updater = {
    version: "1.2.3",
    canUpdate: true,
    refresh: async () => true,
    status: () => update,
    request: vi.fn(async (version: string) => {
      if (version !== "1.3.0")
        throw new RelayUpdateRefusedError(409, "This relay already runs it.");
      return update;
    }),
  };
  await using setup = await startRelay({ updater });
  const { state, tlsPort } = setup;
  const call = operatorRequest(tlsPort);
  await state.addUser("admin", ACCOUNT_PASSWORD);
  const account = await state.signInAccount("admin", ACCOUNT_PASSWORD);
  for (const token of [undefined, account!, "x".repeat(43)]) {
    expect((await call("GET", "update", token)).status).toBe(401);
    expect((await call("POST", "update", token, { version: "1.3.0" })).status).toBe(401);
  }
  expect((await call("POST", "session", undefined, { code: "wrong" })).status).toBe(401);
  expect(updater.request).not.toHaveBeenCalled();

  const code = state.issueOperatorCode();
  const opened = await call("POST", "session", undefined, { code });
  expect(opened.status).toBe(201);
  expect((await call("POST", "session", undefined, { code })).status).toBe(401);
  const { token } = JSON.parse(opened.body) as { token: string };
  expect((await call("POST", "update", token, { version: "1.2.3" })).status).toBe(409);
  const accepted = await call("POST", "update", token, { version: "1.3.0" });
  expect([accepted.status, JSON.parse(accepted.body)]).toEqual([202, update]);
  expect(JSON.parse((await call("GET", "update", token)).body)).toEqual({
    version: "1.2.3",
    update,
  });
  expect((await call("DELETE", "session", token)).status).toBe(204);
  expect((await call("GET", "update", token)).status).toBe(401);
});

it("tells enrolled machines its release and whether it takes updates", async () => {
  const updater = {
    version: "1.2.3",
    canUpdate: true,
    refresh: async () => true,
    status: () => undefined,
    request: async () => Promise.reject(new Error("unused")),
  };
  await using setup = await startRelay({ updater });
  const keys = generateEnvironmentKeyPair();
  setup.state.enroll(setup.state.issueToken(), keys.publicKey, "abcdef");
  const client = setup.tunnel(keys.privateKey);
  const connected = NodeEvents.EventEmitter.once(client, "connected");
  client.start();
  await connected;
  expect(client.relayInfo).toMatchObject({ version: "1.2.3", canUpdate: true });
});

it("allows a granted account to issue an update-only code without operator or enrollment privileges", async () => {
  const updater = {
    version: "1.2.3",
    canUpdate: true,
    refresh: async () => true,
    status: () => undefined,
    request: vi.fn(async (target: string) => ({ id: "one", state: "pending" as const, target })),
  };
  await using setup = await startRelay({ updater });
  const { state, tlsPort } = setup;
  const portal = portalRequest(tlsPort);
  const call = operatorRequest(tlsPort);
  const { username, createdAt } = await state.addUser("admin", ACCOUNT_PASSWORD);
  const accountSession = await state.signInAccount(username, ACCOUNT_PASSWORD);
  const account = "__Host-p0relay=" + accountSession;
  const operator = "__Host-p0relay=" + state.signInOperator(state.issueOperatorCode());
  const grant = { username, createdAt: String(createdAt), action: "allow" };
  expect((await portal(operator)).body).toContain("Allow updates");
  expect((await portal(account)).body).not.toContain("Generate update code");
  expect((await portal(account, "/update-code")).status).toBe(403);
  expect((await portal(account, "/update-permission", grant)).status).toBe(403);
  expect(
    (await portal(operator, "/update-permission", grant, "https://other.relay.test")).status,
  ).toBe(403);
  expect((await portal(operator, "/update-permission", { ...grant, createdAt: "1" })).status).toBe(
    409,
  );
  expect((await portal(operator, "/update-permission", grant)).status).toBe(303);
  expect((await portal(operator)).body).toContain("Revoke updates");
  const page = await portal(account);
  expect(page.body).toContain("Generate update code");
  expect(page.body).not.toContain("/portal/update-permission");
  expect((await portal(account, "/update-code", {}, "https://other.relay.test")).status).toBe(403);
  const issued = await portal(account, "/update-code");
  expect(issued.headers["cache-control"]).toBe("no-store");
  const code = issued.body.match(/id="update-code"[^>]*value="([\w-]{43})"/)?.[1];
  if (!code) throw new Error("Update code missing");
  expect((await portal("", "/operator", { code })).status).toBe(401);
  expect(() => state.enroll(code, generateEnvironmentKeyPair().publicKey)).toThrow(
    "Invalid or expired",
  );
  expect((await call("GET", "update", accountSession)).status).toBe(401);
  const opened = await call("POST", "session", undefined, { code });
  expect(opened.status).toBe(201);
  expect((await call("POST", "session", undefined, { code })).status).toBe(401);
  const { token } = JSON.parse(opened.body) as { token: string };
  expect(state.portalSession(token)).toBeUndefined();
  expect((await portal("__Host-p0relay=" + token, "/revoke", { slug: "abcdef" })).status).toBe(403);
  const requestUpdate = () => call("POST", "update", token, { version: "1.3.0" });
  expect((await requestUpdate()).status).toBe(202);
  expect((await requestUpdate()).status).toBe(401);
  expect(updater.request).toHaveBeenCalledTimes(1);
  expect((await call("GET", "update", token)).status).toBe(200);
  const unused = state.issueUpdateCode(accountSession!)!;
  expect(
    (await portal(operator, "/update-permission", { ...grant, action: "revoke" })).status,
  ).toBe(303);
  expect((await portal(account, "/update-code")).status).toBe(403);
  expect((await call("GET", "update", token)).status).toBe(401);
  expect((await portal(operator, "/update-permission", grant)).status).toBe(303);
  expect((await call("GET", "update", token)).status).toBe(401);
  expect(state.openUpdateSession(unused)).toBeUndefined();
});

it("rechecks update permission, expiry and account identity before consumption and use", async () => {
  const state = new RelayState(":memory:");
  try {
    using now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const user = await state.addUser("alice", ACCOUNT_PASSWORD);
    const account = (await state.signInAccount(user.username, ACCOUNT_PASSWORD))!;
    const grant = (allow: boolean) =>
      state.setUpdatePermission(user.username, user.createdAt, allow);
    expect(grant(true)).toBe(true);
    const first = state.issueUpdateCode(account)!;
    const second = state.issueUpdateCode(account)!;
    expect(state.openUpdateSession(first)).toBeUndefined();
    now.mockReturnValue(301_000);
    expect(state.openUpdateSession(second)).toBeUndefined();
    const session = () => state.openUpdateSession(state.issueUpdateCode(account)!)!;
    const expired = session();
    const revoked = session();
    const signedOut = session();
    state.signOut(signedOut);
    expect(state.authorizeUpdate(signedOut, true)).toBe(false);
    expect(grant(false)).toBe(true);
    expect(grant(true)).toBe(true);
    expect(state.authorizeUpdate(revoked, true)).toBe(false);
    const oldPassword = session();
    await state.setPassword(user.username, "another private password");
    expect(state.issueUpdateCode(account)).toBeUndefined();
    expect(state.authorizeUpdate(oldPassword, true)).toBe(false);
    const fresh = (await state.signInAccount(user.username, "another private password"))!;
    const active = state.openUpdateSession(state.issueUpdateCode(fresh)!)!;
    expect(state.authorizeUpdate(active, false)).toBe(true);
    now.mockReturnValue(1_201_000);
    expect(state.authorizeUpdate(active, true)).toBe(false);
    expect(state.authorizeUpdate(expired, false)).toBe(false);
    state.removeUser(user.username);
    await state.addUser(user.username, ACCOUNT_PASSWORD);
    expect(state.updateAccounts().has(user.username)).toBe(false);
    expect(grant(true)).toBe(false);
  } finally {
    state.close();
  }
});
