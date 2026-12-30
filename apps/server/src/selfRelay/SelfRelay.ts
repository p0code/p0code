import { atExpiry } from "./expiry.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as Deferred from "effect/Deferred";
// Native Ed25519/TLS adapters interoperate with Node sockets and the relay tunnel package.
// @effect-diagnostics nodeBuiltinImport:off
import * as Clock from "effect/Clock";
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeTls from "node:tls";
import {
  enrollEnvironment,
  enrollEnvironmentAccount,
  generateEnvironmentKeyPair,
  isRelayEnrollmentError,
} from "@t3tools/relay-tunnel/auth";
import { AcmeCertificateManager, HttpChallengeStore } from "@t3tools/relay-tunnel/certificates";
import {
  RelayTunnelClient,
  type RelayConnectionSocket,
  type RelayInfo,
} from "@t3tools/relay-tunnel/client";
import type { StreamLabel } from "@t3tools/relay-tunnel/mux";
import {
  closeOperatorSession,
  openOperatorSession,
  readRelayUpdate,
  requestRelayUpdate,
  RelayOperatorError,
} from "@t3tools/relay-tunnel/operator";
import type {
  RelayExposePort,
  SelfRelayLink,
  SelfRelayStatus,
  SelfRelayUpdate,
  SelfRelayUpdateInput,
} from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { describeRelayCertificateError, describeRelayConnectionError } from "./errors.ts";

const PortRecord = Schema.Struct({
  port: Schema.Int,
  access: Schema.Literals(["private", "link"]),
  expiresAt: Schema.Number,
  id: Schema.String,
});
const LinkState = Schema.Struct({
  relayUrl: Schema.String,
  slug: Schema.String,
  privateKey: Schema.String,
  publicKey: Schema.String,
  ports: Schema.Array(PortRecord),
  pairingAccount: Schema.optionalKey(Schema.String),
  /** First handshake only. Setup tokens don't tell us the account name at link time. */
  pendingPairing: Schema.optionalKey(Schema.Union([Schema.Literal(true), Schema.String])),
  /** Domain public tunnel names live under, kept from the first connection after linking. */
  publicDomain: Schema.optionalKey(Schema.String),
  /** True when the linked relay terminates TLS at an external reverse proxy. */
  behindProxy: Schema.optionalKey(Schema.Boolean),
});
type LinkState = typeof LinkState.Type;
// link.json without its private key, which lives in the secret store (the OS keychain).
const StoredLinkState = Schema.Struct({
  ...LinkState.fields,
  privateKey: Schema.optionalKey(Schema.String),
});
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredLinkState));
const encodeStoredState = Schema.encodeSync(Schema.fromJsonString(StoredLinkState));
const TUNNEL_KEY_SECRET = "self-relay-tunnel-key";
/** The relay's updater gives up after 12 minutes, and its operator session lasts 15. */
const RELAY_UPDATE_TIMEOUT = "14 minutes";
const RELAY_UPDATE_POLL = "2 seconds";
const certificateKeySecret = (name: string) => `self-relay-acme-${name}`;
const Claims = Schema.Struct({
  port: Schema.Int,
  id: Schema.String,
  expiresAt: Schema.Number,
  sessionId: Schema.optionalKey(Schema.String),
});
const encodeState = Schema.encodeSync(Schema.fromJsonString(Schema.NullOr(LinkState)));
const decodeClaims = Schema.decodeUnknownSync(Schema.fromJsonString(Claims));
export class SelfRelayError extends Schema.TaggedError<SelfRelayError>()("SelfRelayError", {
  operation: Schema.Literals([
    "load",
    "link",
    "unlink",
    "expose",
    "unexpose",
    "authorize",
    "update",
  ]),
  /** Shown as is. Never holds an operator code or session. */
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.Defect(),
  reason: Schema.optionalKey(
    Schema.Literals([
      "url",
      "host",
      "unconfigured",
      "credentials",
      "conflict",
      "network",
      "tls",
      "not-tls",
      "token",
      "version",
      "rate-limited",
      "response",
    ]),
  ),
}) {
  override get message() {
    if (this.detail !== undefined) return this.detail;
    switch (this.reason) {
      case "url":
        return "Enter an HTTPS relay URL (HTTP is allowed only on loopback).";
      case "host":
        return "The URL does not point at this relay. Use the relay's public HTTPS origin.";
      case "unconfigured":
        return "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).";
      case "credentials":
        return "Wrong username or password";
      case "conflict":
        return "The relay slug or public key is already linked to another environment.";
      case "network":
        return "Could not reach the relay. Check the URL and your network connection.";
      case "tls":
        return "TLS verification failed for the relay. If it uses a private CA, add that CA with T3CODE_RELAY_CA_CERT; otherwise check the relay certificate.";
      case "not-tls":
        return "Port 443 is not speaking TLS. Check the relay URL and that no proxy is intercepting HTTPS.";
      case "token":
        return "The enrollment token is invalid or expired. Create a new one on the relay.";
      case "version":
        return "The relay is running an older or incompatible version. Update it and try again.";
      case "rate-limited":
        return "Too many attempts. Wait a minute and try again.";
      case "response":
        return "The relay could not enroll this environment.";
      default:
        return `Could not ${this.operation} the self-hosted relay.`;
    }
  }
}
const isSelfRelayError = Schema.is(SelfRelayError);

function normalizeRelayUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      !/^\/*$/u.test(url.pathname) ||
      url.search ||
      url.hash
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new SelfRelayError({ operation: "link", reason: "url", cause: null });
  }
}
export interface SelfRelayPublicState {
  readonly linked: boolean;
  readonly connected: boolean;
  readonly slug: string | null;
  readonly relayUrl: string | null;
  readonly publicHosts: boolean;
  readonly publicDomain: string | null;
}

export interface SelfRelayPublicTunnelsHooks {
  readonly allowName: (name: string) => boolean;
  readonly activeNames: () => ReadonlyArray<string>;
  readonly accept: (socket: RelayConnectionSocket, metadata: StreamLabel) => void;
  readonly closeSockets: () => void;
  readonly onStateChange?: (state: SelfRelayPublicState) => void;
}

export class SelfRelay extends Context.Service<
  SelfRelay,
  {
    readonly status: Effect.Effect<SelfRelayStatus>;
    readonly statusFor: (relayUrl?: string) => Effect.Effect<SelfRelayStatus, SelfRelayError>;
    readonly whenReady: Effect.Effect<void>;
    readonly publicOrigin: Effect.Effect<string | null>;
    readonly link: (input: SelfRelayLink) => Effect.Effect<SelfRelayStatus, SelfRelayError>;
    readonly pairPeer: (input: {
      workspace?: { accountName: string; slug: string };
      environmentId: string;
      host: string;
    }) => Effect.Effect<{ host: string; pairingCode: string }, SelfRelayError>;
    readonly setAccountPairing: (input: {
      relayUrl: string;
      slug: string;
      accountName: string;
      enabled: boolean;
    }) => Effect.Effect<SelfRelayStatus, SelfRelayError>;
    readonly unlink: () => Effect.Effect<void, SelfRelayError>;
    /** Asks the linked relay to install a release. Only its operator's one-time code allows it. */
    readonly updateRelay: (
      input: SelfRelayUpdateInput,
    ) => Effect.Effect<SelfRelayUpdate, SelfRelayError>;
    readonly exposePort: (input: RelayExposePort) => Effect.Effect<{ url: string }, SelfRelayError>;
    readonly unexposePort: (port: number) => Effect.Effect<void, SelfRelayError>;
    readonly portLink: (
      port: number,
      sessionId: string,
    ) => Effect.Effect<{ url: string }, SelfRelayError>;
    readonly authorizePort: (
      port: number,
      token: string,
    ) => Effect.Effect<{ sessionId?: string } | null>;
    readonly attach: (
      server: NodeHttp.Server,
      forwarded: (socket: RelayConnectionSocket, metadata: StreamLabel) => void,
      issuePairing?: (expectedEnvironmentId: string | null) => Promise<string | null>,
    ) => Effect.Effect<void>;
    readonly attachPublicTunnels: (hooks: SelfRelayPublicTunnelsHooks) => Effect.Effect<void>;
  }
>()("p0/selfRelay/SelfRelay") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const certificateKeys = {
    get: (name: string) =>
      runPromise(
        secrets
          .get(certificateKeySecret(name))
          .pipe(Effect.map(Option.match({ onNone: () => undefined, onSome: Buffer.from }))),
      ),
    set: (name: string, value: Buffer) =>
      runPromise(secrets.set(certificateKeySecret(name), value)),
  };
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const ready = yield* Deferred.make<void>();
  const fs = yield* FileSystem.FileSystem;
  const clock = yield* Clock.Clock;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const relayUpdateLock = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;
  const directory = path.join(config.stateDir, "self-relay");
  const statePath = path.join(directory, "link.json");
  const manual = yield* Config.String("T3CODE_PUBLIC_ORIGIN").pipe(Config.option);
  const acmeDirectory = yield* Config.String("T3CODE_ACME_DIRECTORY").pipe(Config.option);
  const acmeEmail = yield* Config.String("T3CODE_ACME_EMAIL").pipe(Config.option);
  const certPath = yield* Config.String("T3CODE_RELAY_CERT").pipe(Config.option);
  const keyPath = yield* Config.String("T3CODE_RELAY_KEY").pipe(Config.option);
  const relayCaPath = yield* Config.String("T3CODE_RELAY_CA_CERT").pipe(Config.option);
  const relayCa = Option.isSome(relayCaPath)
    ? yield* fs.readFile(relayCaPath.value).pipe(Effect.orDie)
    : undefined;
  const normalizeOrigin = (value: string) => {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error("Expected HTTPS origin");
    return url.origin;
  };
  const manualOrigin = Option.isSome(manual)
    ? yield* Effect.try({
        try: () => normalizeOrigin(manual.value),
        catch: (cause) => new SelfRelayError({ operation: "load", cause }),
      }).pipe(Effect.orDie)
    : null;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(Effect.orDie);
  const forwardedSockets = new Map<RelayConnectionSocket, number>();
  const revokeSockets = (port?: number) => {
    for (const [socket, exposedPort] of forwardedSockets)
      if (port === undefined || port === exposedPort) socket.destroy();
  };
  let state: LinkState | null = null;
  let relayUpdate: (SelfRelayUpdate & { readonly relayUrl: string }) | undefined;
  let client: RelayTunnelClient | undefined;
  let certificates: AcmeCertificateManager | undefined;
  let connected = false;
  let advertisedProxy: boolean | undefined;
  const tlsModeChanged = () =>
    advertisedProxy !== undefined && advertisedProxy !== Boolean(state?.behindProxy);
  let certificate: SelfRelayStatus["certificate"] = "unlinked";
  let tunnelProblem: string | null = null;
  let certificateProblem: string | null = null;
  let target:
    | {
        server: NodeHttp.Server;
        issuePairing:
          | ((expectedEnvironmentId: string | null) => Promise<string | null>)
          | undefined;
        forwarded: (socket: RelayConnectionSocket, metadata: StreamLabel) => void;
      }
    | undefined;
  let publicTunnels: SelfRelayPublicTunnelsHooks | undefined;
  /** Where the connected relay puts public names, or null when it does not route any. */
  const advertisedDomain = () =>
    state && client?.relayInfo?.features.includes("public-hosts")
      ? (client.relayInfo.publicDomain ?? new URL(state.relayUrl).hostname)
      : null;
  // The relay is untrusted for content: on a domain of its choosing it could terminate TLS itself.
  const publicDomainChanged = () => {
    const advertised = advertisedDomain();
    return (
      advertised !== null && state?.publicDomain !== undefined && state.publicDomain !== advertised
    );
  };
  const publicDomainProblem = () =>
    publicDomainChanged()
      ? `The relay moved public tunnels from ${state?.publicDomain} to ${advertisedDomain()}, so they are off. If you expected this, link the relay again to accept the new domain.`
      : null;
  const currentPublicState = (): SelfRelayPublicState => {
    const refused = publicDomainChanged() || tlsModeChanged();
    return {
      linked: state !== null,
      connected,
      slug: state?.slug ?? null,

      relayUrl: state?.relayUrl ?? null,
      publicHosts: !refused && advertisedDomain() !== null,
      publicDomain: refused ? null : (client?.relayInfo?.publicDomain ?? null),
    };
  };
  const notifyPublicTunnels = () => {
    publicTunnels?.onStateChange?.(currentPublicState());
  };
  const origin = () =>
    !ManagedLimits.allowsRemoteClients(policy)
      ? null
      : (manualOrigin ??
        (state && ManagedLimits.allowsConnect(policy)
          ? `https://${state.slug}.${new URL(state.relayUrl).hostname}`
          : null));
  const portOrigin = (port: number) =>
    state ? `https://${port}-${state.slug}.${new URL(state.relayUrl).hostname}` : null;
  const stop = () => {
    revokeSockets();
    publicTunnels?.closeSockets();
    client?.stop();
    certificates?.close();
    client = undefined;
    certificates = undefined;
    advertisedProxy = undefined;
    connected = false;
    certificate = "unlinked";
    tunnelProblem = null;
    certificateProblem = null;
    notifyPublicTunnels();
  };
  const ownPort = () => {
    const address = target?.server.address();
    return typeof address === "object" && address ? address.port : config.port;
  };
  /**
   * The exposure that lets `port` be reached now. Exposures are stored, so they can predate the
   * managed policy or the port this server listens on.
   */
  const forwardable = (port: number) =>
    ManagedLimits.allowsPreviewTunnel(policy) && port !== ownPort()
      ? state?.ports.find(
          (entry) => entry.port === port && entry.expiresAt > clock.currentTimeMillisUnsafe(),
        )
      : undefined;
  const start = () => {
    stop();
    if (!state || !target || !ManagedLimits.allowsConnect(policy)) return;
    const current = state;
    const currentTarget = target;
    const behindProxy = current.behindProxy === true;
    const challenges = new HttpChallengeStore();
    certificate = "pending";
    const makeCertificates = () => {
      const manager = new AcmeCertificateManager({
        directory: path.join(directory, "certificates"),
        challenges,
        keys: certificateKeys,
        ...(Option.isSome(acmeDirectory) ? { directoryUrl: acmeDirectory.value } : {}),
        ...(Option.isSome(acmeEmail) ? { email: acmeEmail.value } : {}),
        ...(Option.isSome(certPath) && Option.isSome(keyPath)
          ? { byo: { cert: certPath.value, key: keyPath.value } }
          : {}),
        onError: (error, retryAt) => {
          if (certificates !== manager) return;
          certificate = "error";
          certificateProblem = describeRelayCertificateError(
            error,
            `${current.slug}.${new URL(current.relayUrl).hostname}`,
            retryAt,
          );
        },
        onSuccess: (hostname) => {
          if (
            certificates !== manager ||
            hostname !== `${current.slug}.${new URL(current.relayUrl).hostname}`
          )
            return;
          certificate = "ready";
          certificateProblem = null;
          Deferred.doneUnsafe(ready, Effect.void);
        },
      });
      return manager;
    };
    const tunnel = new RelayTunnelClient({
      relayUrl: current.relayUrl,
      slug: current.slug,
      privateKey: current.privateKey,
      challenges,
      allowBehindProxy: behindProxy,
      ...(current.pairingAccount && currentTarget.issuePairing
        ? {
            onAccountPair: async (expectedEnvironmentId: string | null): Promise<string | null> => {
              const allowed = (): boolean =>
                client === tunnel &&
                connected &&
                !tlsModeChanged() &&
                ManagedLimits.allowsConnect(policy) &&
                tunnel.relayInfo?.accountPairing === true &&
                state?.pairingAccount !== undefined &&
                state.pairingAccount === tunnel.relayInfo.accountName;
              if (!allowed() || !currentTarget.issuePairing) return null;
              const code = await currentTarget.issuePairing(expectedEnvironmentId);
              return allowed() ? code : null;
            },
          }
        : {}),
      ...(relayCa
        ? {
            webSocketOptions: {
              ca: [...NodeTls.rootCertificates, Buffer.from(relayCa)],
            },
          }
        : {}),
      allowLabel: (label) =>
        "port" in label
          ? forwardable(label.port) !== undefined
          : !publicDomainChanged() && (publicTunnels?.allowName(label.name) ?? false),
      getSecureContext: async (hostname) => {
        const manager = client === tunnel ? certificates : undefined;
        if (!manager) throw new Error("Certificates are terminated by the relay reverse proxy");
        try {
          const context = await manager.getSecureContext(hostname);
          if (
            certificates === manager &&
            hostname === `${current.slug}.${new URL(current.relayUrl).hostname}`
          ) {
            certificate = "ready";
            certificateProblem = null;
          }
          return context;
        } catch (error) {
          if (certificates === manager) certificate = "error";
          throw error;
        }
      },
      onSecureConnection: (socket, metadata) => {
        if (client !== tunnel || tlsModeChanged()) {
          socket.destroy();
          return;
        }
        if (metadata.port !== undefined) {
          const record = forwardable(metadata.port);
          if (!record) {
            socket.destroy();
            return;
          }
          forwardedSockets.set(socket, metadata.port);
          const cancelExpiry = atExpiry(
            record.expiresAt,
            () => clock.currentTimeMillisUnsafe(),
            () => socket.destroy(),
          );
          socket.once("close", () => {
            cancelExpiry();
            forwardedSockets.delete(socket);
          });
          currentTarget.forwarded(socket, metadata);
        } else if (metadata.name !== undefined) {
          if (!publicTunnels?.allowName(metadata.name)) {
            socket.destroy();
            return;
          }
          publicTunnels.accept(socket, metadata);
        } else currentTarget.server.emit("connection", socket);
      },
    });
    client = tunnel;
    tunnel.on("connected", (info?: RelayInfo) => {
      if (client !== tunnel) return;
      connected = true;
      tunnelProblem = null;
      advertisedProxy = (info ?? tunnel.relayInfo)?.features.includes("behind-proxy") === true;
      if (tlsModeChanged()) {
        // A previously failed order can still have a scheduled retry after a reconnect.
        certificates?.close();
        certificates = undefined;
        certificate = "error";
        certificateProblem = advertisedProxy
          ? "The relay switched to reverse-proxy mode. The proxy and relay can read traffic. If you trust both, link the relay again."
          : "The relay switched to end-to-end TLS. If you expected this, link the relay again.";
        notifyPublicTunnels();
        return;
      }
      notifyPublicTunnels();
      void runPromise(
        finishEnrollment(tunnel, info ?? tunnel.relayInfo).pipe(
          Effect.andThen(keepPublicDomain),
          lock.withPermits(1),
          Effect.catch((error) => Effect.logWarning(error.message)),
        ),
      );
      if (behindProxy) {
        certificateProblem = null;
        certificate = "ready";
        Deferred.doneUnsafe(ready, Effect.void);
        return;
      }
      if (!certificates) {
        certificateProblem = null;
        certificate = "pending";
        certificates = makeCertificates();
      }
      const manager = certificates;
      void manager.getSecureContext(current.slug + "." + new URL(current.relayUrl).hostname).then(
        () => {
          if (certificates === manager) {
            certificate = "ready";
            certificateProblem = null;
            Deferred.doneUnsafe(ready, Effect.void);
          }
        },
        () => {
          if (certificates === manager) certificate = "error";
        },
      );
    });
    tunnel.on("disconnected", () => {
      if (client === tunnel) {
        connected = false;
        notifyPublicTunnels();
      }
    });
    tunnel.on("connectionError", (error: unknown) => {
      if (client !== tunnel) return;
      tunnelProblem = describeRelayConnectionError(error, current.relayUrl);
    });
    tunnel.start();
  };
  const writeState = (next: LinkState) => {
    const { privateKey: _privateKey, ...stored } = next;
    return writeFileStringAtomically({
      filePath: statePath,
      contents: encodeStoredState(stored),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  };
  const withPrivateKey = Effect.fn("SelfRelay.withPrivateKey")(function* (
    stored: typeof StoredLinkState.Type,
  ) {
    if (stored.privateKey !== undefined) {
      // Written by an earlier version: move the key out of link.json.
      const linked = { ...stored, privateKey: stored.privateKey };
      yield* secrets.set(TUNNEL_KEY_SECRET, new TextEncoder().encode(stored.privateKey));
      yield* writeState(linked);
      return linked;
    }
    const key = yield* secrets.get(TUNNEL_KEY_SECRET);
    if (Option.isNone(key)) {
      return yield* new SelfRelayError({
        operation: "load",
        cause: "The relay tunnel key is missing.",
      });
    }
    return { ...stored, privateKey: new TextDecoder().decode(key.value) };
  });
  const reload = Effect.fn("SelfRelay.reload")(
    function* () {
      const stored = yield* fs.readFileString(statePath).pipe(
        Effect.flatMap(decodeState),
        Effect.catchIf(
          (error) =>
            "reason" in error &&
            typeof error.reason === "object" &&
            error.reason !== null &&
            "_tag" in error.reason &&
            error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      const next = stored === null ? null : yield* withPrivateKey(stored);
      if (encodeState(next) === encodeState(state)) return;
      state = next;
      start();
    },
    Effect.mapError((cause) =>
      isSelfRelayError(cause) ? cause : new SelfRelayError({ operation: "load", cause }),
    ),
  );
  yield* reload();
  yield* fs.watch(directory).pipe(
    Stream.filter((event) => event.path.endsWith("link.json")),
    Stream.runForEach(() =>
      reload().pipe(
        lock.withPermits(1),
        Effect.catch((error) => Effect.logWarning(error.message)),
      ),
    ),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  const persist = (next: LinkState, operation: SelfRelayError["operation"]) =>
    writeState(next).pipe(
      Effect.mapError((cause) => new SelfRelayError({ operation, cause })),
      Effect.tap(() =>
        Effect.sync(() => {
          const restart =
            state?.slug !== next.slug ||
            state?.pairingAccount !== next.pairingAccount ||
            (next.pendingPairing !== undefined && state?.pendingPairing !== next.pendingPairing) ||
            state?.privateKey !== next.privateKey ||
            state?.relayUrl !== next.relayUrl ||
            Boolean(state?.behindProxy) !== Boolean(next.behindProxy);
          state = next;
          if (restart) start();
        }),
      ),
    );
  const keepPublicDomain = Effect.suspend(() => {
    const domain = advertisedDomain();
    return state && domain !== null && state.publicDomain === undefined
      ? persist({ ...state, publicDomain: domain }, "link")
      : Effect.void;
  });
  const finishEnrollment = (tunnel: RelayTunnelClient, info: RelayInfo | undefined) =>
    Effect.suspend(() => {
      if (client !== tunnel || !state?.pendingPairing) return Effect.void;
      const { pendingPairing, ...link } = state;
      // Never infer consent from an old link or bind a later account on reconnect.
      const account = info?.accountPairing && info.accountName;
      return persist(
        account && (pendingPairing === true || pendingPairing === account)
          ? { ...link, pairingAccount: account }
          : link,
        "authorize",
      );
    });
  const publicOrigin = Effect.sync(origin);
  const status = Effect.gen(function* () {
    const stored = yield* fs
      .readFileString(path.join(directory, "certificates", "account.json"))
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ uri: Schema.String }))),
        ),
        Effect.orElseSucceed(() => null),
      );
    const accountUri =
      !state || state.behindProxy || tlsModeChanged()
        ? null
        : (certificates?.accountUri ?? stored?.uri ?? null);
    const publicState = currentPublicState();
    const relayHost = state ? new URL(state.relayUrl).hostname : null;
    const peerOrigin = (slug: string) => "https://" + slug + "." + relayHost;
    const publicHostDomain = publicState.publicDomain ?? relayHost;
    const caaHosts =
      state && accountUri && relayHost
        ? Array.from(
            new Set([
              `${state.slug}.${relayHost}`,
              ...state.ports
                .filter((port) => port.expiresAt > clock.currentTimeMillisUnsafe())
                .map((port) => `${port.port}-${state!.slug}.${relayHost}`),
              ...(publicHostDomain
                ? (publicTunnels?.activeNames() ?? []).map(
                    (name) => `${name}-${state!.slug}.${publicHostDomain}`,
                  )
                : []),
            ]),
          )
        : [];
    return {
      slug: state?.slug ?? null,
      ...(state?.pairingAccount
        ? { accountName: state.pairingAccount, accountPairingEnabled: true }
        : connected &&
            client?.relayInfo?.accountPairing &&
            client.relayInfo.accountName &&
            !tlsModeChanged()
          ? { accountName: client.relayInfo.accountName, accountPairingEnabled: false }
          : {}),
      linked: state !== null,
      connected,
      relayUrl: state?.relayUrl ?? null,
      publicOrigin: origin(),
      certificate,
      ...(state ? { behindProxy: advertisedProxy ?? Boolean(state.behindProxy) } : {}),
      ...(tlsModeChanged() ? { tlsModeChanged: true } : {}),
      problem:
        tunnelProblem ??
        (tlsModeChanged() ? certificateProblem : (publicDomainProblem() ?? certificateProblem)),
      acmeAccountUri: accountUri,
      caaRecords:
        accountUri === null
          ? []
          : caaHosts.map(
              (host) =>
                `${host} CAA 0 issue "letsencrypt.org; accounturi=${accountUri}; validationmethods=http-01"`,
            ),
      ...(connected && relayHost && client?.relayInfo
        ? {
            peerOrigins: client.relayInfo.peers?.map(peerOrigin) ?? [],
            ...(client.relayInfo.onlinePeers
              ? { onlinePeerOrigins: client.relayInfo.onlinePeers.map(peerOrigin) }
              : {}),
            ...(client.relayInfo.pairablePeers && !tlsModeChanged()
              ? { pairablePeerOrigins: client.relayInfo.pairablePeers.map(peerOrigin) }
              : {}),
            deployOrigins: client.relayInfo.deployOrigins ?? [],
          }
        : {}),
      ...(connected && client?.relayInfo?.version
        ? {
            relayVersion: client.relayInfo.version,
            relayCanUpdate: client.relayInfo.canUpdate === true,
          }
        : {}),
      ...(relayUpdate !== undefined && relayUpdate.relayUrl === state?.relayUrl
        ? {
            relayUpdate: {
              id: relayUpdate.id,
              state: relayUpdate.state,
              target: relayUpdate.target,
              ...(relayUpdate.error === undefined ? {} : { error: relayUpdate.error }),
            },
          }
        : {}),
      publicHosts: publicState.publicHosts,
      publicDomain: publicState.publicDomain,
      ports:
        state?.ports
          .filter((port) => port.expiresAt > clock.currentTimeMillisUnsafe())
          .map((port) => ({
            port: port.port,
            access: port.access,
            expiresAt: port.expiresAt,
            origin: portOrigin(port.port)!,
          })) ?? [],
    } satisfies SelfRelayStatus;
  });
  const sign = (claims: typeof Claims.Type) => {
    if (!state) throw new Error("Relay is unlinked");
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = NodeCrypto.createHmac(
      "sha256",
      Buffer.from(
        NodeCrypto.hkdfSync("sha256", state.privateKey, "p0code-self-relay", "port-link-v1", 32),
      ),
    )
      .update(`port:${payload}`)
      .digest("base64url");
    return `${payload}.${signature}`;
  };
  const portLink = Effect.fn("SelfRelay.portLink")(function* (port: number, sessionId: string) {
    if (!ManagedLimits.allowsPreviewTunnel(policy))
      return yield* new SelfRelayError({
        operation: "authorize",
        cause: ManagedLimits.refusePreviewTunnel(policy),
      });
    return yield* Effect.try({
      try: () => {
        const record = forwardable(port);
        if (!record) throw new Error("Port is not exposed");
        const token = sign({ port, id: record.id, expiresAt: record.expiresAt, sessionId });
        return { url: `${portOrigin(port)}/?t=${token}` };
      },
      catch: (cause) => new SelfRelayError({ operation: "authorize", cause }),
    });
  });
  const relayRequestOptions = relayCa === undefined ? {} : { ca: Buffer.from(relayCa) };
  /** Follows an accepted update through the relay's restart, then ends the operator session. */
  const followRelayUpdate = (relayUrl: string, session: string, accepted: SelfRelayUpdate) => {
    const settle = (result: Pick<SelfRelayUpdate, "state" | "error">) =>
      Effect.sync(() => {
        if (relayUpdate?.id === accepted.id) relayUpdate = { relayUrl, ...accepted, ...result };
      });
    const read = Effect.promise(() =>
      readRelayUpdate(relayUrl, session, relayRequestOptions).then(
        ({ version, update }): Pick<SelfRelayUpdate, "state" | "error"> => {
          if (update?.id !== accepted.id)
            return { state: "failed", error: "The relay lost track of the update." };
          // The updater reports success before the new relay is the one answering.
          if (update.state === "done" && version !== accepted.target) return { state: "running" };
          return {
            state: update.state,
            ...(update.error === undefined ? {} : { error: update.error }),
          };
        },
        // The relay is away while it restarts. Only its own refusal ends the wait.
        (error): Pick<SelfRelayUpdate, "state" | "error"> =>
          error instanceof RelayOperatorError && error.status === 401
            ? { state: "failed", error: "The relay ended the operator session." }
            : { state: "running" },
      ),
    );
    const poll: Effect.Effect<void> = read.pipe(
      Effect.tap(settle),
      Effect.flatMap((result) =>
        result.state === "done" || result.state === "failed"
          ? Effect.void
          : Effect.sleep(RELAY_UPDATE_POLL).pipe(Effect.andThen(Effect.suspend(() => poll))),
      ),
    );
    return poll.pipe(
      Effect.timeoutOrElse({
        duration: RELAY_UPDATE_TIMEOUT,
        orElse: () =>
          settle({
            state: "failed",
            error: "The relay did not report back. Check it on the relay host.",
          }),
      }),
      Effect.andThen(endOperatorSession(relayUrl, session)),
    );
  };
  const endOperatorSession = (relayUrl: string, session: string) =>
    Effect.promise(() =>
      closeOperatorSession(relayUrl, session, relayRequestOptions).catch(() => undefined),
    );
  return SelfRelay.of({
    status,
    statusFor: Effect.fn("SelfRelay.statusFor")(function* () {
      return yield* status;
    }),
    publicOrigin,
    whenReady: Deferred.await(ready),
    attach: Effect.fn("SelfRelay.attach")((server, forwarded, issuePairing) =>
      Effect.sync(() => {
        target = { server, forwarded, issuePairing };
        start();
      }),
    ),
    attachPublicTunnels: Effect.fn("SelfRelay.attachPublicTunnels")((hooks) =>
      Effect.sync(() => {
        publicTunnels = hooks;
        hooks.onStateChange?.(currentPublicState());
      }),
    ),
    setAccountPairing: Effect.fn("SelfRelay.setAccountPairing")(function* (input) {
      const info = client?.relayInfo;
      if (
        !state ||
        input.slug !== state.slug ||
        input.relayUrl !== state.relayUrl ||
        (input.enabled
          ? !target?.issuePairing ||
            !connected ||
            !ManagedLimits.allowsConnect(policy) ||
            tlsModeChanged() ||
            !info?.accountPairing ||
            !input.accountName ||
            input.accountName !== info.accountName
          : input.accountName !== state.pairingAccount)
      ) {
        return yield* new SelfRelayError({
          operation: "authorize",
          cause: null,
          detail: "Refresh the relay connection and try again.",
        });
      }
      const { pairingAccount: _previous, pendingPairing: _pending, ...link } = state;
      yield* persist(
        input.enabled ? { ...link, pairingAccount: input.accountName } : link,
        "authorize",
      );
      return yield* status;
    }, lock.withPermits(1)),
    pairPeer: Effect.fn("SelfRelay.pairPeer")(function* (input) {
      const tunnel = client;
      const info = tunnel?.relayInfo;
      const refuse = () =>
        new SelfRelayError({
          operation: "authorize",
          cause: null,
          detail: "Relay account pairing is unavailable for this machine.",
        });
      if (
        !state ||
        !connected ||
        !ManagedLimits.allowsConnect(policy) ||
        tlsModeChanged() ||
        !tunnel ||
        !info?.accountPairing ||
        !info.accountName
      )
        return yield* refuse();
      const domain = new URL(state.relayUrl).hostname;
      const slug = info.peers?.find((peer) => input.host === "https://" + peer + "." + domain);
      if (!slug || slug === state.slug) return yield* refuse();
      if (
        input.workspace &&
        (input.workspace.slug !== state.slug ||
          input.workspace.accountName !== info.accountName ||
          !info.pairablePeers?.includes(slug))
      )
        return yield* refuse();
      const pairingCode = yield* Effect.tryPromise({
        try: () => tunnel.requestAccountPair(slug, input.environmentId),
        catch: refuse,
      });
      if (
        !pairingCode ||
        client !== tunnel ||
        !connected ||
        tlsModeChanged() ||
        tunnel.relayInfo?.accountName !== info.accountName
      )
        return yield* refuse();
      return { host: input.host, pairingCode };
    }),
    link: Effect.fn("SelfRelay.link")(function* (input) {
      return yield* Effect.gen(function* () {
        if (!ManagedLimits.allowsConnect(policy))
          return yield* new SelfRelayError({
            operation: "link",
            cause: ManagedLimits.refuseConnect(policy),
          });
        const relayUrl = yield* Effect.try({
          try: () => normalizeRelayUrl(input.relayUrl),
          catch: () => new SelfRelayError({ operation: "link", reason: "url", cause: null }),
        });
        const keys =
          state && !("token" in input)
            ? { privateKey: state.privateKey, publicKey: state.publicKey }
            : generateEnvironmentKeyPair();
        const requestOptions = relayCa === undefined ? {} : { ca: Buffer.from(relayCa) };
        const enrollmentFailure = (cause: unknown) =>
          new SelfRelayError({
            operation: "link",
            reason: isRelayEnrollmentError(cause) ? cause.reason : "response",
            cause: null,
          });
        const enrolled =
          "token" in input
            ? yield* Effect.tryPromise({
                try: () =>
                  enrollEnvironment(
                    relayUrl,
                    input.token,
                    keys.publicKey,
                    undefined,
                    requestOptions,
                  ),
                catch: enrollmentFailure,
              })
            : yield* Effect.tryPromise({
                try: () =>
                  enrollEnvironmentAccount(relayUrl, input, keys.publicKey, requestOptions),
                catch: enrollmentFailure,
              });
        if (enrolled.relayHost !== new URL(relayUrl).hostname)
          return yield* new SelfRelayError({ operation: "link", reason: "host", cause: null });
        if (!/^[a-z][a-z0-9]{5,31}$/.test(enrolled.slug))
          return yield* new SelfRelayError({ operation: "link", reason: "response", cause: null });
        // Older clients omit the switch. Default on for a new enrollment only.
        // A saved link without a grant may be an explicit opt-out.
        const sameLink = state?.relayUrl === relayUrl && state.slug === enrolled.slug;
        const allowPairing =
          input.allowAccountPairing ??
          (!sameLink || state?.pairingAccount !== undefined || state?.pendingPairing !== undefined);
        const next: LinkState = {
          ...keys,
          relayUrl,
          slug: enrolled.slug,
          ports: [],
          ...(allowPairing
            ? { pendingPairing: "token" in input ? true : input.username.trim().toLowerCase() }
            : {}),
          ...(enrolled.behindProxy ? { behindProxy: true } : {}),
        };
        yield* secrets
          .set(TUNNEL_KEY_SECRET, new TextEncoder().encode(next.privateKey))
          .pipe(Effect.mapError((cause) => new SelfRelayError({ operation: "link", cause })));
        yield* persist(next, "link");
        // Linking the same slug again keeps the tunnel up, so no new connection does this.
        yield* keepPublicDomain;
        notifyPublicTunnels();
        return yield* status;
      }).pipe(lock.withPermits(1));
    }),
    unlink: Effect.fn("SelfRelay.unlink")(
      function* () {
        yield* fs.remove(statePath, { force: true });
        state = null;
        stop();
        yield* secrets.remove(TUNNEL_KEY_SECRET);
      },
      Effect.mapError((cause) => new SelfRelayError({ operation: "unlink", cause })),
      lock.withPermits(1),
    ),
    updateRelay: Effect.fn("SelfRelay.updateRelay")(function* (input) {
      const refuse = (detail: string) =>
        new SelfRelayError({ operation: "update", cause: null, detail });
      const refusal = managedUpdateRefusal(policy.document, cliReleaseChannelOf(input.version));
      if (refusal !== undefined) return yield* refuse(refusal);
      const info = connected ? client?.relayInfo : undefined;
      if (state === null || state.relayUrl !== input.relayUrl)
        return yield* refuse("This machine is linked to another relay now. Review updates again.");
      if (info === undefined) return yield* refuse("The relay is not connected.");
      if (info.canUpdate !== true || info.version === undefined)
        return yield* refuse("This relay is not set up for updates from p0code.");
      if (compareSemverVersions(input.version, info.version) <= 0)
        return yield* refuse(`The relay already runs ${info.version}.`);
      if (relayUpdate?.state === "pending" || relayUpdate?.state === "running")
        return yield* refuse("A relay update is already running.");
      // Causes stay out of these errors: they can quote what was sent.
      const failed = (cause: unknown) =>
        cause instanceof RelayOperatorError
          ? refuse(cause.message)
          : new SelfRelayError({
              operation: "update",
              cause: null,
              reason: isRelayEnrollmentError(cause) ? cause.reason : "response",
            });
      const session = yield* Effect.tryPromise({
        try: () => openOperatorSession(input.relayUrl, input.operatorCode, relayRequestOptions),
        catch: failed,
      });
      const accepted = yield* Effect.tryPromise({
        try: () => requestRelayUpdate(input.relayUrl, session, input.version, relayRequestOptions),
        catch: failed,
      }).pipe(Effect.tapError(() => endOperatorSession(input.relayUrl, session)));
      relayUpdate = { relayUrl: input.relayUrl, ...accepted };
      yield* Effect.logInfo("Relay update requested", { version: accepted.target });
      yield* followRelayUpdate(input.relayUrl, session, accepted).pipe(Effect.forkIn(scope));
      return accepted;
    }, relayUpdateLock.withPermits(1)),
    exposePort: Effect.fn("SelfRelay.exposePort")(function* (input) {
      return yield* Effect.gen(function* () {
        if (!ManagedLimits.allowsConnect(policy))
          return yield* new SelfRelayError({
            operation: "expose",
            cause: ManagedLimits.refuseConnect(policy),
          });
        if (!ManagedLimits.allowsPreviewTunnel(policy))
          return yield* new SelfRelayError({
            operation: "expose",
            cause: ManagedLimits.refusePreviewTunnel(policy),
          });
        if (
          !state ||
          !Number.isInteger(input.port) ||
          input.port < 1 ||
          input.port > 65535 ||
          input.port === ownPort() ||
          input.expiresInSeconds < 60 ||
          input.expiresInSeconds > 2592000
        )
          return yield* new SelfRelayError({
            operation: "expose",
            cause: new Error("Invalid port exposure"),
          });
        const record = {
          port: input.port,
          access: input.access,
          expiresAt: clock.currentTimeMillisUnsafe() + input.expiresInSeconds * 1000,
          id: NodeCrypto.randomUUID(),
        };
        yield* persist(
          {
            ...state,
            ports: [...state.ports.filter((entry) => entry.port !== input.port), record],
          },
          "expose",
        );
        revokeSockets(input.port);
        return {
          url: `${portOrigin(input.port)}/${input.access === "link" ? `?t=${sign(record)}` : ""}`,
        };
      }).pipe(lock.withPermits(1));
    }),
    unexposePort: Effect.fn("SelfRelay.unexposePort")(function* (port) {
      if (state)
        yield* persist(
          { ...state, ports: state.ports.filter((entry) => entry.port !== port) },
          "unexpose",
        );
      revokeSockets(port);
    }, lock.withPermits(1)),
    portLink,
    authorizePort: Effect.fn("SelfRelay.authorizePort")(function* (port, token) {
      return yield* Effect.try({
        try: () => {
          if (!state) return null;
          const [payload, signature, extra] = token.split(".");
          if (!payload || !signature || extra) return null;
          const expected = NodeCrypto.createHmac(
            "sha256",
            Buffer.from(
              NodeCrypto.hkdfSync(
                "sha256",
                state.privateKey,
                "p0code-self-relay",
                "port-link-v1",
                32,
              ),
            ),
          )
            .update(`port:${payload}`)
            .digest();
          const actual = Buffer.from(signature, "base64url");
          if (actual.length !== expected.length || !NodeCrypto.timingSafeEqual(actual, expected))
            return null;
          const claims = decodeClaims(Buffer.from(payload, "base64url").toString());
          const record = forwardable(port);
          if (
            record?.id !== claims.id ||
            claims.port !== port ||
            claims.expiresAt > record.expiresAt ||
            claims.expiresAt <= clock.currentTimeMillisUnsafe() ||
            (record.access === "private" && !claims.sessionId)
          )
            return null;
          return claims.sessionId ? { sessionId: claims.sessionId } : {};
        },
        catch: (cause) => new SelfRelayError({ operation: "authorize", cause }),
      }).pipe(Effect.orElseSucceed(() => null));
    }),
  });
});
export const layer = Layer.effect(SelfRelay, make);
