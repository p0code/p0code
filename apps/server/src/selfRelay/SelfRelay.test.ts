// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { testCertificate } from "../../../../packages/relay-tunnel/src/testing/certificate.ts";
import * as Schema from "effect/Schema";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import { generateEnvironmentKeyPair } from "@t3tools/relay-tunnel/auth";
import { memoryKeychainStore } from "@t3tools/shared/credentialKeychain";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SelfRelay from "./SelfRelay.ts";

const certificateMocks = vi.hoisted(() => ({
  options: [] as Array<{
    closed?: boolean;
    onError?: (error: Error, retryAt: number) => void;
    onSuccess?: (hostname: string) => void;
  }>,
}));
type MockTunnel = {
  relayInfo: {
    features: string[];
    accountPairing?: boolean;
    accountName?: string;
    peers?: string[];
    onlinePeers?: string[];
    pairablePeers?: string[];
    publicDomain?: string;
    version?: string;
    canUpdate?: boolean;
  };
  readonly options: {
    allowLabel: (label: { port: number } | { name: string }) => boolean;
    onAccountPair?: (expectedId: string | null) => Promise<string | null>;
    allowBehindProxy: boolean;
    getSecureContext: (hostname: string) => Promise<unknown>;
  };
  emit: (event: "connected") => boolean;
};
const tunnelMocks = vi.hoisted(() => ({
  relayInfo: { features: [] } as MockTunnel["relayInfo"],
  tunnels: [] as MockTunnel[],
}));
vi.mock("@t3tools/relay-tunnel/client", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    RelayTunnelClient: class extends EventEmitter {
      relayInfo = tunnelMocks.relayInfo;
      readonly options: MockTunnel["options"];
      constructor(options: MockTunnel["options"]) {
        super();
        this.options = options;
        tunnelMocks.tunnels.push(this);
      }
      async requestAccountPair(slug: string, id: string) {
        return slug === "another" && id === "test-env" ? "ONEUSE" : null;
      }
      start(): void {
        this.emit("connected");
      }
      stop(): void {}
    },
  };
});
vi.mock("@t3tools/relay-tunnel/certificates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/relay-tunnel/certificates")>();
  return {
    ...actual,
    AcmeCertificateManager: class {
      accountUri = null;
      private readonly options: (typeof certificateMocks.options)[number];
      constructor(options: (typeof certificateMocks.options)[number]) {
        this.options = options;
        certificateMocks.options.push(options);
      }
      getSecureContext(): Promise<never> {
        const error = new Error(
          "Fetching http://abcdef.relay.example.com/.well-known/acme-challenge/token: Timeout during connect (likely firewall problem)",
        );
        this.options.onError?.(error, 1_800_000_000_000);
        return Promise.reject(error);
      }
      close(): void {
        this.options.closed = true;
      }
    },
  };
});

// A port left in link.json from before the policy applied, as the server would load it.
type StoredPort = {
  readonly port: number;
  readonly access: "private" | "link";
  readonly expiresAt: number;
  readonly id: string;
};
const layerConfig = (ports: ReadonlyArray<StoredPort> = [], keys = generateEnvironmentKeyPair()) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${config.stateDir}/self-relay`, { recursive: true });
      yield* fs.makeDirectory(`${config.stateDir}/self-relay/certificates`, { recursive: true });
      yield* fs.writeFileString(
        `${config.stateDir}/self-relay/certificates/account.json`,
        JSON.stringify({ uri: "https://acme-v02.api.letsencrypt.org/acme/acct/123" }),
      );
      yield* fs.writeFileString(
        `${config.stateDir}/self-relay/link.json`,
        JSON.stringify({ relayUrl: "https://relay.example.com", slug: "abcdef", ...keys, ports }),
      );
      return config;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "self-relay-test-" })));
const makeLayer = (
  document?: ManagedPolicyDocument,
  ports: ReadonlyArray<StoredPort> = [],
  keys?: ReturnType<typeof generateEnvironmentKeyPair>,
) => {
  const keychain = memoryKeychainStore();
  return SelfRelay.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layerWithKeychain(keychain)),
    Layer.provide(ManagedPolicy.layerTest(document)),
    Layer.provideMerge(layerConfig(ports, keys)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );
};
const makeLayerWithEnv = (env: Record<string, string>) =>
  makeLayer().pipe(
    Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env))),
  );
const token = (url: string) => new URL(url).searchParams.get("t") ?? "";

function startTlsRelay(cert: Buffer, key: Buffer) {
  return new Promise<{ server: NodeHttps.Server; url: string }>((resolve, reject) => {
    const server = NodeHttps.createServer({ cert, key }, async (request, response) => {
      for await (const _chunk of request) {
        // Drain the body so the response can be written.
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ slug: "linked123", relayHost: "localhost" }));
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Missing HTTPS address"));
        return;
      }
      resolve({ server, url: `https://localhost:${address.port}` });
    });
  });
}

it.effect(
  "persists exposure, validates signed link grants, rotates old links, and revokes them",
  () =>
    Effect.gen(function* () {
      const relay = yield* SelfRelay.SelfRelay;
      expect(yield* relay.publicOrigin).toBe("https://abcdef.relay.example.com");
      const first = yield* relay.exposePort({ port: 3000, access: "link", expiresInSeconds: 3600 });
      expect(first.url).toMatch(/^https:\/\/3000-abcdef.relay.example.com\/\?t=/);
      expect(yield* relay.authorizePort(3000, token(first.url))).toEqual({});
      const status = yield* relay.status;
      expect(status.caaRecords).toEqual(
        ["abcdef", "3000-abcdef"].map(
          (label) =>
            `${label}.relay.example.com CAA 0 issue "letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/123; validationmethods=http-01"`,
        ),
      );
      expect(yield* relay.authorizePort(3001, token(first.url))).toBeNull();
      expect(yield* relay.authorizePort(3000, token(first.url) + "bad")).toBeNull();
      const second = yield* relay.exposePort({
        port: 3000,
        access: "link",
        expiresInSeconds: 3600,
      });
      expect(yield* relay.authorizePort(3000, token(first.url))).toBeNull();
      expect(yield* relay.authorizePort(3000, token(second.url))).toEqual({});
      yield* relay.unexposePort(3000);
      expect(yield* relay.authorizePort(3000, token(second.url))).toBeNull();
      expect((yield* relay.status).ports).toEqual([]);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "private ports require a session-bound grant, expire, and refuse the environment port",
  () =>
    Effect.gen(function* () {
      const relay = yield* SelfRelay.SelfRelay;
      const ownPort = (yield* ServerConfig.ServerConfig).port;
      const privateUrl = yield* relay.exposePort({
        port: 3001,
        access: "private",
        expiresInSeconds: 60,
      });
      expect(token(privateUrl.url)).toBe("");
      expect(yield* relay.authorizePort(3001, "")).toBeNull();
      const opened = yield* relay.portLink(3001, "session-1");
      expect(yield* relay.authorizePort(3001, token(opened.url))).toEqual({
        sessionId: "session-1",
      });
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const storedFile = yield* fs
        .readFileString(`${config.stateDir}/self-relay/link.json`)
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(
                Schema.Struct({ privateKey: Schema.optionalKey(Schema.String) }),
              ),
            ),
          ),
        );
      expect(storedFile.privateKey).toBeUndefined();
      const storedKey = yield* secrets.get("self-relay-tunnel-key");
      expect(Option.isSome(storedKey)).toBe(true);
      const privateKey = new TextDecoder().decode(Option.getOrThrow(storedKey));
      const raw = JSON.parse(
        Buffer.from(token(opened.url).split(".")[0]!, "base64url").toString(),
      ) as { port: number; id: string; sessionId: string; expiresAt: number };
      const payload = Buffer.from(
        JSON.stringify({ ...raw, expiresAt: raw.expiresAt + 60_000 }),
      ).toString("base64url");
      const key = Buffer.from(
        NodeCrypto.hkdfSync("sha256", privateKey, "p0code-self-relay", "port-link-v1", 32),
      );
      const signature = NodeCrypto.createHmac("sha256", key)
        .update(`port:${payload}`)
        .digest("base64url");
      expect(yield* relay.authorizePort(3001, `${payload}.${signature}`)).toBeNull();
      const oldSignature = NodeCrypto.createHmac("sha256", privateKey)
        .update(`port:${payload}`)
        .digest("base64url");
      expect(yield* relay.authorizePort(3001, `${payload}.${oldSignature}`)).toBeNull();
      yield* TestClock.adjust("61 seconds");
      expect(yield* relay.authorizePort(3001, token(opened.url))).toBeNull();
      const result = yield* relay
        .exposePort({ port: ownPort, access: "link", expiresInSeconds: 60 })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      yield* relay.unlink();
      expect(yield* relay.publicOrigin).toBeNull();
      expect((yield* relay.status).linked).toBe(false);
      expect(Option.isNone(yield* secrets.get("self-relay-tunnel-key"))).toBe(true);
    }).pipe(Effect.provide(makeLayer())),
);

const noPreviewTunnel: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { previewTunnel: false },
};
it.effect("refuses port forwarding when the managed policy denies preview tunnels", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const exposed = yield* relay
      .exposePort({ port: 3000, access: "link", expiresInSeconds: 3600 })
      .pipe(Effect.result);
    expect(exposed._tag).toBe("Failure");
    if (exposed._tag === "Failure")
      expect(String(exposed.failure.cause)).toContain("does not allow port forwarding");
  }).pipe(Effect.provide(makeLayer(noPreviewTunnel))),
);

it.effect("refuses links to a port exposed before the policy denied preview tunnels", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const opened = yield* relay.portLink(3000, "session-1").pipe(Effect.result);
    expect(opened._tag).toBe("Failure");
    if (opened._tag === "Failure")
      expect(String(opened.failure.cause)).toContain("does not allow port forwarding");
  }).pipe(
    Effect.provide(
      makeLayer(noPreviewTunnel, [
        { port: 3000, access: "private", expiresAt: 4_102_444_800_000, id: "port-1" },
      ]),
    ),
  ),
);

it.effect(
  "a stored exposure grants nothing once the policy or the server's port rules it out",
  () =>
    Effect.gen(function* () {
      const stored = { port: 3000, access: "link", expiresAt: 4_102_444_800_000, id: "p" } as const;
      const keys = generateEnvironmentKeyPair();
      const payload = Buffer.from(
        JSON.stringify({ port: stored.port, id: stored.id, expiresAt: stored.expiresAt }),
      ).toString("base64url");
      const signature = NodeCrypto.createHmac(
        "sha256",
        Buffer.from(
          NodeCrypto.hkdfSync("sha256", keys.privateKey, "p0code-self-relay", "port-link-v1", 32),
        ),
      )
        .update(`port:${payload}`)
        .digest("base64url");
      const grantUnder = (document?: ManagedPolicyDocument, serverPort?: number) =>
        Effect.gen(function* () {
          const relay = yield* SelfRelay.SelfRelay;
          if (serverPort !== undefined) {
            const server = NodeHttp.createServer();
            server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: serverPort });
            yield* relay.attach(server, () => {});
          }
          return yield* relay.authorizePort(stored.port, `${payload}.${signature}`);
        }).pipe(Effect.provide(makeLayer(document, [stored], keys)));

      expect(yield* grantUnder()).toEqual({});
      expect(yield* grantUnder(noPreviewTunnel)).toBeNull();
      expect(yield* grantUnder(undefined, stored.port)).toBeNull();
    }),
);

const httpRelay = (
  statusCode: number,
  onEnroll: (body: unknown) => void = () => {},
  behindProxy = false,
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        onEnroll(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(statusCode, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            statusCode === 200
              ? {
                  slug: "linked123",
                  relayHost: "LOCALHOST",
                  ...(behindProxy ? { behindProxy } : {}),
                }
              : { error: "secret-password unknown user disabled account" },
          ),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
      return { server, url: `http://localhost:${address.port}` };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );

it.live("links an account using the existing key and persists no password", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const keyBefore = yield* secrets.get("self-relay-tunnel-key");
    const storedBefore = JSON.parse(
      yield* fs.readFileString(`${config.stateDir}/self-relay/link.json`),
    ) as { publicKey: string };
    const http = yield* httpRelay(200, (body) =>
      expect(body).toEqual({
        username: "howard",
        password: "secret-password",
        desiredSlug: "linked123",
        publicKey: storedBefore.publicKey,
      }),
    );
    const status = yield* relay.link({
      relayUrl: `${http.url.replace("localhost", "LOCALHOST")}///`,
      username: "howard",
      password: "secret-password",
      desiredSlug: "linked123",
    });
    expect(status).toMatchObject({
      linked: true,
      slug: "linked123",
      relayUrl: http.url,
      publicOrigin: "https://linked123.localhost",
    });
    expect(yield* secrets.get("self-relay-tunnel-key")).toEqual(keyBefore);
    const stored = yield* fs.readFileString(`${config.stateDir}/self-relay/link.json`);
    expect(stored).not.toContain("password");
    expect(JSON.parse(stored)).toMatchObject({ pendingPairing: "howard" });
    expect(JSON.stringify(status)).not.toContain("secret-password");
    expect(yield* fs.exists(`${config.stateDir}/settings.json`)).toBe(false);
    yield* relay.unlink();
    expect((yield* relay.statusFor(http.url)).linked).toBe(false);
    expect((yield* relay.statusFor(http.url)).problem).toBeNull();
  }).pipe(Effect.provide(makeLayer())),
);

it.live("keeps the public domain it linked with until the relay is linked again", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const http = yield* httpRelay(200);
    const account = { relayUrl: http.url, username: "howard", password: "secret-password" };
    const storedDomain = fs
      .readFileString(`${config.stateDir}/self-relay/link.json`)
      .pipe(Effect.map((text) => (JSON.parse(text) as { publicDomain?: string }).publicDomain));
    const reconnect = Effect.fnUntraced(function* (publicDomain: string) {
      const tunnel = tunnelMocks.tunnels.at(-1)!;
      tunnel.relayInfo = { features: ["public-hosts"], publicDomain };
      tunnel.emit("connected");
      // Saving the domain holds the same lock, so this returns after it.
      yield* relay.unexposePort(1);
      return tunnel;
    });
    yield* relay.attach(NodeHttp.createServer(), () => {});
    yield* relay.attachPublicTunnels({
      allowName: () => true,
      activeNames: () => [],
      accept: () => {},
      closeSockets: () => {},
    });
    yield* relay.link(account);
    expect(yield* storedDomain).toBeUndefined();

    // A link without a saved domain adopts the first one it sees.
    const adopted = yield* reconnect("first.example");
    expect(yield* storedDomain).toBe("first.example");
    expect(adopted.options.allowLabel({ name: "docs" })).toBe(true);
    expect(yield* relay.status).toMatchObject({
      publicHosts: true,
      publicDomain: "first.example",
    });

    yield* relay.exposePort({ port: 3000, access: "link", expiresInSeconds: 3600 });
    const moved = yield* reconnect("second.example");
    expect(moved.options.allowLabel({ name: "docs" })).toBe(false);
    expect(moved.options.allowLabel({ port: 3000 })).toBe(true);
    const refused = yield* relay.status;
    expect(refused).toMatchObject({ connected: true, publicHosts: false, publicDomain: null });
    expect(refused.problem).toContain("link the relay again");
    expect(yield* storedDomain).toBe("first.example");

    const accepted = yield* relay.link(account);
    expect(accepted).toMatchObject({ publicHosts: true, publicDomain: "second.example" });
    expect(accepted.problem ?? "").not.toContain("link the relay again");
    expect(yield* storedDomain).toBe("second.example");
    expect(moved.options.allowLabel({ name: "docs" })).toBe(true);
  }).pipe(Effect.provide(makeLayer())),
);

it.live.each([
  [401, "Wrong username or password"],
  [
    404,
    "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).",
  ],
  [409, "The relay slug or public key is already linked to another environment."],
  [429, "Too many attempts. Wait a minute and try again."],
  [500, "The relay could not enroll this environment."],
] as const)(
  "maps account enrollment %s without exposing relay text or passwords",
  ([statusCode, message]) =>
    Effect.gen(function* () {
      const relay = yield* SelfRelay.SelfRelay;
      const http = yield* httpRelay(statusCode);
      const result = yield* relay
        .link({ relayUrl: http.url, username: "unknown", password: "secret-password" })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message).toBe(message);
        expect(JSON.stringify(result.failure)).not.toContain("secret-password");
        expect(result.failure.cause).toBeNull();
      }
      expect((yield* relay.status).relayUrl).toBe("https://relay.example.com");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("refuses invalid and insecure relay URLs before sending account credentials", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    for (const relayUrl of [
      "invalid",
      "http://example.com",
      "https://user:secret-password@example.com",
      "https://example.com/path",
      "https://example.com?password=secret-password",
      "ftp://localhost",
    ]) {
      const result = yield* relay
        .link({ relayUrl, username: "howard", password: "secret-password" })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("url");
        expect(JSON.stringify(result.failure)).not.toContain("secret-password");
      }
    }
  }).pipe(Effect.provide(makeLayer())),
);

it.live("reports relay network failures separately", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const http = yield* Effect.scoped(httpRelay(200));
    const result = yield* relay
      .link({ relayUrl: http.url, username: "howard", password: "secret-password" })
      .pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.reason).toBe("network");
  }).pipe(Effect.provide(makeLayer())),
);

const closeServer = (server: NodeHttps.Server) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );

it.live("uses T3CODE_RELAY_CA_CERT when linking to a private-CA relay", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "self-relay-ca-"));
  const fixture = testCertificate(directory, "localhost", "relay");
  return Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const started = yield* Effect.promise(() => startTlsRelay(fixture.cert, fixture.key));
    try {
      const status = yield* relay.link({
        relayUrl: started.url,
        username: "howard",
        password: "correct horse battery",
      });
      expect(status.linked).toBe(true);
      expect(status.slug).toBe("linked123");
    } finally {
      yield* closeServer(started.server);
      yield* Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true }));
    }
  }).pipe(Effect.provide(makeLayerWithEnv({ T3CODE_RELAY_CA_CERT: fixture.certFile })));
});

it.live("names a TLS failure when the private CA is not configured", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "self-relay-ca-"));
  const fixture = testCertificate(directory, "localhost", "relay");
  return Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const started = yield* Effect.promise(() => startTlsRelay(fixture.cert, fixture.key));
    try {
      const result = yield* relay
        .link({ relayUrl: started.url, username: "howard", password: "correct horse battery" })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.reason).toBe("tls");
    } finally {
      yield* closeServer(started.server);
      yield* Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true }));
    }
  }).pipe(Effect.provide(makeLayer()));
});

it.live(
  "stops certificate retries when a relay switches modes and accepts proxy traffic only after relinking",
  () =>
    Effect.gen(function* () {
      const relay = yield* SelfRelay.SelfRelay;
      yield* relay.attach(NodeHttp.createServer(), () => {});
      const direct = tunnelMocks.tunnels.at(-1)!;
      const oldManager = certificateMocks.options.at(-1)!;
      const managerCount = certificateMocks.options.length;
      direct.relayInfo = { features: ["behind-proxy"] };
      direct.emit("connected");
      expect(direct.options.allowBehindProxy).toBe(false);
      expect(oldManager.closed).toBe(true);
      oldManager.onSuccess!("abcdef.relay.example.com");
      yield* Effect.promise(() =>
        expect(direct.options.getSecureContext("abcdef.relay.example.com")).rejects.toThrow(
          /proxy/i,
        ),
      );
      expect(yield* relay.status).toMatchObject({
        connected: true,
        behindProxy: true,
        tlsModeChanged: true,
        certificate: "error",
        problem: expect.stringMatching(/link the relay again/i),
        acmeAccountUri: null,
        caaRecords: [],
      });

      const http = yield* httpRelay(200, undefined, true);
      tunnelMocks.relayInfo = { features: ["behind-proxy"] };
      try {
        const status = yield* relay.link({ relayUrl: http.url, token: "test" });
        expect(status).toMatchObject({
          behindProxy: true,
          certificate: "ready",
          problem: null,
          acmeAccountUri: null,
          caaRecords: [],
        });
        expect(status.tlsModeChanged).toBeUndefined();
        const proxy = tunnelMocks.tunnels.at(-1)!;
        expect(proxy.options.allowBehindProxy).toBe(true);
        proxy.relayInfo = { features: [] };
        proxy.emit("connected");
        expect(yield* relay.status).toMatchObject({
          behindProxy: false,
          tlsModeChanged: true,
          certificate: "error",
          caaRecords: [],
        });
        expect(certificateMocks.options).toHaveLength(managerCount);
      } finally {
        tunnelMocks.relayInfo = { features: [] };
      }
    }).pipe(Effect.provide(makeLayer())),
);

it.live(
  "binds new links to the first authenticated account and never enables a later account",
  () =>
    Effect.gen(function* () {
      const relay = yield* SelfRelay.SelfRelay;
      const http = yield* httpRelay(200);
      const issue = vi.fn(async () => "ONEUSE");
      const account = { features: [], accountName: "owner", accountPairing: true };
      const link = { relayUrl: http.url, token: "setup" };
      const attach = () => relay.attach(NodeHttp.createServer(), () => {}, issue);
      // Synchronize with any queued handshake writes under the relay lock.
      const settled = () => relay.unexposePort(1);
      try {
        tunnelMocks.relayInfo = account;
        yield* attach();
        yield* relay.link(link);
        yield* settled();
        expect(yield* relay.status).toMatchObject({
          accountName: "owner",
          accountPairingEnabled: true,
        });
        const tunnel = tunnelMocks.tunnels.at(-1)!;
        expect(yield* Effect.promise(() => tunnel.options.onAccountPair!(null))).toBe("ONEUSE");
        tunnel.relayInfo = { ...account, accountName: "other" };
        expect(yield* Effect.promise(() => tunnel.options.onAccountPair!(null))).toBeNull();

        const credentials = {
          relayUrl: http.url,
          username: " Owner ",
          password: "test",
        };
        yield* relay.link(credentials);
        yield* settled();
        expect((yield* relay.status).accountPairingEnabled).toBe(true);
        yield* relay.link({ ...credentials, username: "someone" });
        yield* settled();
        expect((yield* relay.status).accountPairingEnabled).toBe(false);
        yield* relay.link({ ...link, allowAccountPairing: false });
        yield* settled();
        expect((yield* relay.status).accountPairingEnabled).toBe(false);
        expect(tunnelMocks.tunnels.at(-1)?.options.onAccountPair).toBeUndefined();

        yield* relay.link(credentials);
        yield* settled();
        expect((yield* relay.status).accountPairingEnabled).toBe(false);

        tunnelMocks.relayInfo = { features: [] };
        yield* relay.link({ ...link, allowAccountPairing: true });
        yield* settled();
        tunnelMocks.relayInfo = account;
        yield* attach();
        yield* settled();
        expect((yield* relay.status).accountPairingEnabled).toBe(false);
        expect(tunnelMocks.tunnels.at(-1)?.options.onAccountPair).toBeUndefined();
        expect(issue).toHaveBeenCalledTimes(1);
      } finally {
        tunnelMocks.relayInfo = { features: [] };
      }
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("pins account pairing to the reviewed link and stops issuing codes after opt-out", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const input = {
      slug: "abcdef",
      relayUrl: "https://relay.example.com",
      accountName: "owner",
      enabled: true,
    };
    const issue = vi.fn(async () => "SECRET");
    tunnelMocks.relayInfo = {
      features: [],
      accountName: "owner",
      accountPairing: true,
      peers: ["another", "offline"],
      onlinePeers: ["another"],
      pairablePeers: ["another"],
    };
    try {
      yield* relay.attach(NodeHttp.createServer(), () => {}, issue);
      expect(tunnelMocks.tunnels.at(-1)?.options.onAccountPair).toBeUndefined();
      expect((yield* relay.status).accountPairingEnabled).toBe(false);
      expect(
        yield* relay.setAccountPairing({ ...input, accountName: "someone" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
      const host = "https://another.relay.example.com";
      expect(
        yield* relay
          .pairPeer({ environmentId: "test-env", host: host + ".invalid" })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
      expect(yield* relay.status).toMatchObject({
        onlinePeerOrigins: [host],
        pairablePeerOrigins: [host],
      });
      const workspace = { accountName: "owner", slug: "abcdef" };
      const automatic = { environmentId: "test-env", host, workspace };
      expect(yield* relay.pairPeer(automatic)).toEqual({ host, pairingCode: "ONEUSE" });
      for (const changed of [
        { workspace: { ...workspace, accountName: "other" } },
        { workspace: { ...workspace, slug: "other" } },
        { host: "https://offline.relay.example.com" },
      ]) {
        expect(
          yield* relay.pairPeer({ ...automatic, ...changed }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" });
      }
      expect(yield* relay.pairPeer({ environmentId: "test-env", host })).toEqual({
        host,
        pairingCode: "ONEUSE",
      });
      yield* relay.setAccountPairing(input);
      const tunnel = tunnelMocks.tunnels.at(-1)!;
      const ask = () => Effect.promise(() => tunnel.options.onAccountPair!(null));
      expect(yield* ask()).toBe("SECRET");
      tunnel.relayInfo = { features: [], accountPairing: true, accountName: "someone" };
      expect(yield* ask()).toBeNull();
      tunnel.relayInfo = tunnelMocks.relayInfo;
      yield* relay.setAccountPairing({ ...input, enabled: false });
      expect(yield* ask()).toBeNull();
      expect(issue).toHaveBeenCalledTimes(1);
    } finally {
      tunnelMocks.relayInfo = { features: [] };
    }
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("clears the certificate error when a background retry succeeds", () =>
  Effect.gen(function* () {
    const relay = yield* SelfRelay.SelfRelay;
    const server = NodeHttp.createServer();
    yield* relay.attach(server, () => {});
    const failed = yield* relay.status;
    expect(failed.certificate).toBe("error");
    expect(failed.problem).toContain("Port 80");
    const manager = certificateMocks.options.at(-1);
    expect(manager?.onSuccess).toBeTypeOf("function");
    manager!.onSuccess!("abcdef.relay.example.com");
    const recovered = yield* relay.status;
    expect(recovered.certificate).toBe("ready");
    expect(recovered.problem).toBeNull();
    server.close();
  }).pipe(Effect.provide(makeLayer())),
);

/** A relay that enrolls, trades the code "good" for a session, and finishes an update when told. */
const updatableRelay = Effect.acquireRelease(
  Effect.promise(async () => {
    const session = "s".repeat(43);
    const calls: string[] = [];
    const update = { id: "one", state: "pending", target: "1.3.0" };
    const relay = { version: "1.2.3", update, calls, url: "" };
    const server = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const reply = (status: number, value?: unknown) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(value === undefined ? undefined : JSON.stringify(value));
      if (!request.url?.startsWith("/_hhh/operator/"))
        return reply(200, { slug: "linked123", relayHost: "localhost" });
      calls.push(`${request.method} ${request.url.slice("/_hhh/operator/".length)}`);
      if (request.method === "POST" && request.url.endsWith("/session"))
        return body.code === "good" ? reply(201, { token: session }) : reply(401);
      if (request.headers.authorization !== `Bearer ${session}`) return reply(401);
      if (request.method === "DELETE") return reply(204);
      return request.method === "POST"
        ? reply(202, relay.update)
        : reply(200, { version: relay.version, update: relay.update });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
    relay.url = `http://localhost:${address.port}`;
    return { relay, server };
  }),
  ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
).pipe(Effect.map(({ relay }) => relay));

const linkUpdatable = Effect.fnUntraced(function* (info: {
  version?: string;
  canUpdate?: boolean;
}) {
  tunnelMocks.relayInfo = { features: [], ...info };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      tunnelMocks.relayInfo = { features: [] };
    }),
  );
  const http = yield* updatableRelay;
  const relay = yield* SelfRelay.SelfRelay;
  yield* relay.attach(NodeHttp.createServer(), () => {});
  yield* relay.link({ relayUrl: http.url, username: "howard", password: "secret-password" });
  const update = (input: { relayUrl?: string; version?: string; operatorCode?: string } = {}) =>
    relay.updateRelay({ relayUrl: http.url, version: "1.3.0", operatorCode: "good", ...input });
  return { http, relay, update };
});

it.live("updates the relay with an operator code, follows it, and signs out", () =>
  Effect.gen(function* () {
    const { http, relay, update } = yield* linkUpdatable({ version: "1.2.3", canUpdate: true });
    expect(yield* relay.status).toMatchObject({ relayVersion: "1.2.3", relayCanUpdate: true });

    const wrong = yield* update({ operatorCode: "secret-code" }).pipe(Effect.flip);
    expect(wrong.message).toContain("Invalid or expired operator code");
    expect(JSON.stringify(wrong)).not.toContain("secret-code");
    expect((yield* relay.status).relayUpdate).toBeUndefined();

    expect(yield* update()).toEqual({ id: "one", state: "pending", target: "1.3.0" });
    expect((yield* update().pipe(Effect.flip)).message).toBe("A relay update is already running.");
    // The updater finishes before the new relay answers.
    http.update = { ...http.update, state: "done" };
    const reads = () => http.calls.filter((call) => call === "GET update").length;
    const seen = reads();
    // The second read starts only after the first one's result was recorded.
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(seen + 2), { timeout: 10_000 }),
    );
    expect((yield* relay.status).relayUpdate?.state).toBe("running");
    http.version = "1.3.0";
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(http.calls.at(-1)).toBe("DELETE session"), { timeout: 10_000 }),
    );
    expect((yield* relay.status).relayUpdate?.state).toBe("done");
  }).pipe(Effect.provide(makeLayer())),
);

it.live("refuses a relay update without spending the operator code", () =>
  Effect.gen(function* () {
    const { http, update } = yield* linkUpdatable({ version: "1.2.3", canUpdate: true });
    for (const input of [
      { relayUrl: "https://other.example.com" },
      { version: "1.2.3" },
      { version: "1.2.2" },
    ]) {
      expect((yield* update(input).pipe(Effect.result))._tag).toBe("Failure");
    }
    expect(http.calls).toEqual([]);
  }).pipe(Effect.provide(makeLayer())),
);

it.live("refuses a relay its operator did not set up for updates", () =>
  Effect.gen(function* () {
    const { http, relay, update } = yield* linkUpdatable({ version: "1.2.3" });
    expect((yield* relay.status).relayCanUpdate).toBe(false);
    expect((yield* update().pipe(Effect.flip)).message).toContain("not set up for updates");
    expect(http.calls).toEqual([]);
  }).pipe(Effect.provide(makeLayer())),
);

it.live("refuses a relay update the managed policy turns off", () =>
  Effect.gen(function* () {
    const { http, update } = yield* linkUpdatable({ version: "1.2.3", canUpdate: true });
    expect((yield* update().pipe(Effect.result))._tag).toBe("Failure");
    expect(http.calls).toEqual([]);
  }).pipe(
    Effect.provide(
      makeLayer({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "off" } },
      }),
    ),
  ),
);
