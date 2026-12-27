import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  authScopeResponse,
  AuthAdministrativeClientScopes,
  AuthDeployOperateScope,
  AuthOrchestrationReadScope,
  AuthPluginsManageScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import migration123 from "../persistence/Migrations/123_AuthPluginsManageScope.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

// The standard grant before migration 126 added `deploy:operate`.
const legacyStandardScopes = AuthStandardClientScopes.filter(
  (scope) => scope !== AuthDeployOperateScope,
);

const TEST_SERVER_PORT = 13_773;

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
        port: TEST_SERVER_PORT,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const layerEnvironmentAuth = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  persistence = SqlitePersistence.layerMemory,
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(persistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

const makeCookieRequest = (
  cookieName: string,
  sessionToken: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: {},
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const makeBearerRequest = (
  token: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {},
    headers: {
      authorization: `Bearer ${token}`,
    },
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth.layer",
  (it) => {
    it.effect(
      "revokes legacy cloud-connect sessions and pairing links on each idempotent startup",
      () =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const links = yield* PairingGrantStore.PairingGrantStore;
          const legacy = yield* sessions.issue({ subject: "cloud-connect" });
          yield* links.issueOneTimeToken({ subject: "cloud-connect" });
          const retained = yield* sessions.issue({ subject: "one-time-token" });
          for (let pass = 0; pass < 2; pass++) {
            yield* EnvironmentAuth.make.pipe(
              Effect.provide(
                Layer.merge(
                  ManagedPolicy.layerTest(),
                  ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig())),
                ),
              ),
            );
            expect(
              (yield* sessions.listActive()).some(
                (session) => session.sessionId === legacy.sessionId,
              ),
            ).toBe(false);
            expect(
              (yield* links.listActive()).some((link) => link.subject === "cloud-connect"),
            ).toBe(false);
            expect(
              (yield* sessions.listActive()).some(
                (session) => session.sessionId === retained.sessionId,
              ),
            ).toBe(true);
          }
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("uses the reusable dev cookie without overriding a normal scoped cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
        const pairing = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });
        const scopedExchange = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const request = {
          cookies: {
            [sessions.cookieName]: scopedExchange.sessionToken,
            [devExchange.cookieName ?? "missing"]: devExchange.sessionToken,
          },
          headers: {},
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
        >[0];

        const authenticated = yield* serverAuth.authenticateHttpRequest(request);
        expect(devExchange.cookieName).toMatch(/^t3_dev_session_/);
        expect(devExchange.expireNormalCookie).toBe(true);
        expect(devExchange.response).toMatchObject(
          authScopeResponse(AuthAdministrativeClientScopes),
        );
        expect(authenticated.scopes).toEqual(["orchestration:read"]);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("does not fall back to the dev cookie after a normal cookie is rejected", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
        const pairing = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });
        const scopedExchange = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const scoped = yield* sessions.verify(scopedExchange.sessionToken);
        yield* sessions.revoke(scoped.sessionId);
        const request = {
          cookies: {
            [sessions.cookieName]: scopedExchange.sessionToken,
            [devExchange.cookieName ?? "missing"]: devExchange.sessionToken,
          },
          headers: {},
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
        >[0];

        const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));
        expect(error._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("does not use the dev cookie when Authorization is invalid or empty", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
        for (const authorization of [
          "Bearer invalid",
          "bearer invalid",
          "bEaReR invalid",
          "Basic invalid",
          "",
        ] as const) {
          const request = {
            cookies: { [devExchange.cookieName ?? "missing"]: devExchange.sessionToken },
            headers: { authorization },
          } as unknown as Parameters<
            EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
          >[0];
          const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));
          expect(EnvironmentAuth.isServerAuthCredentialError(error)).toBe(true);
        }
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("exchanges the reusable dev token for a local scoped OAuth session", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const token = "reusable-dev-auth-token-that-is-long-enough";
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );

        expect(exchanged.access_token).not.toBe(token);
        expect(exchanged.scope).toBe("orchestration:read");
        const dpop = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: "test-proof-key" },
        );
        expect(dpop.access_token).not.toBe(token);
        expect(dpop.access_token).not.toBe(exchanged.access_token);
        expect(dpop.token_type).toBe("DPoP");
        expect(dpop.scope).toBe("orchestration:read");

        const secondBearer = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          token,
          ["orchestration:read"],
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(exchanged.access_token),
        );
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(secondBearer.access_token),
        );
        expect(firstSession.subject).toBe("reusable-dev-token-child");
        expect(secondSession.subject).toBe("reusable-dev-token-child");
        expect((yield* sessions.verify(token)).subject).toBe("reusable-dev-token");
        const before = yield* serverAuth.listClientSessions(firstSession.sessionId);
        const denied = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, ["review:write"], requestMetadata)
          .pipe(Effect.flip);
        expect(denied._tag).toBe("ServerAuthScopeNotGrantedError");
        const empty = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(token, [], requestMetadata)
          .pipe(Effect.flip);
        expect(empty._tag).toBe("ServerAuthScopeNotGrantedError");
        expect(yield* serverAuth.listClientSessions(firstSession.sessionId)).toEqual(before);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
          }),
        ),
      ),
    );

    it.effect("prefers a bearer token over a stale legacy cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const bearer = yield* serverAuth.issueSession();
        const verified = yield* serverAuth.authenticateHttpRequest({
          cookies: { [sessions.legacyCookieName ?? "t3_session"]: "stale" },
          headers: { authorization: `Bearer ${bearer.token}` },
        } as never);

        expect(verified.sessionId).toBe(bearer.sessionId);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("prefers a bearer token over an empty primary cookie", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const bearer = yield* serverAuth.issueSession();
        const verified = yield* serverAuth.authenticateHttpRequest({
          cookies: { [sessions.cookieName]: "" },
          headers: { authorization: `Bearer ${bearer.token}` },
        } as never);

        expect(verified.sessionId).toBe(bearer.sessionId);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("a pairing code bound to a device key pairs only that device, renewably", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const admin = yield* serverAuth.issueSession({ label: "Owner" });
        const key = makeDpopKey();
        const other = makeDpopKey();
        const pairing = yield* serverAuth.issuePairingCredential({}, key.thumbprint);
        const redeem = (thumbprint?: string) =>
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            pairing.credential,
            undefined,
            requestMetadata,
            thumbprint ? { proofKeyThumbprint: thumbprint } : undefined,
          );

        // A code read off the network is useless without the device's key.
        expect((yield* Effect.flip(redeem(other.thumbprint)))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        expect((yield* Effect.flip(redeem()))._tag).toBe("ServerAuthInvalidCredentialError");
        const paired = yield* redeem(key.thumbprint);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        expect(
          (yield* serverAuth.listClientSessions(admin.sessionId)).some(
            (session) => session.sessionId === sessionId,
          ),
        ).toBe(true);
        yield* TestClock.adjust("2 hours");
        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect((yield* sessions.verify(renewed.access_token)).sessionId).toBe(sessionId);

        expect(yield* serverAuth.revokeClientSession(admin.sessionId, sessionId)).toBe(true);
        const refused = yield* serverAuth
          .renewAccessToken(renewed.access_token, key.thumbprint, Effect.void)
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("renews a peer link's session while it is used, and no other MCP client's", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const day = 24 * 60 * 60 * 1000;
        const issue = (peerLink: boolean) =>
          serverAuth.issueMcpClientSession({
            label: peerLink ? "T3 Code · A" : "ChatGPT",
            access: "auto",
            peerLink,
            client: requestMetadata,
          });
        const use = (session: { readonly token: string }) =>
          serverAuth.authenticateMcpClient(makeBearerRequest(session.token)).pipe(
            Effect.map((client) => client.linkExpiresAt?.epochMilliseconds ?? null),
            Effect.catchTags({
              ServerAuthInvalidCredentialError: () => Effect.succeed("refused" as const),
            }),
          );
        const listedExpiry = (session: { readonly sessionId: string }) =>
          serverAuth
            .listSessions()
            .pipe(
              Effect.map(
                (sessions) =>
                  sessions.find((listed) => listed.sessionId === session.sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );
        const issuedAt = (yield* DateTime.now).epochMilliseconds;
        const used = yield* issue(true);
        const idle = yield* issue(true);
        const revoked = yield* issue(true);
        const outside = yield* issue(false);

        // Within a day of its full lifetime, a call leaves the session row alone.
        yield* TestClock.adjust("12 hours");
        expect(yield* use(used)).toBe(issuedAt + 30 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 30 * day);

        yield* TestClock.adjust("468 hours");
        expect(yield* use(used)).toBe(issuedAt + 50 * day);
        expect(yield* listedExpiry(used)).toBe(issuedAt + 50 * day);
        expect(yield* use(outside)).toBeNull();
        expect(yield* listedExpiry(outside)).toBe(issuedAt + 30 * day);
        expect(yield* serverAuth.revokeSession(revoked.sessionId)).toBe(true);
        expect(yield* use(revoked)).toBe("refused");

        // Day 40: past the token's own 30 days, so only the renewal keeps the used link.
        yield* TestClock.adjust("20 days");
        expect(yield* use(used)).toBe(issuedAt + 70 * day);
        expect(yield* use(idle)).toBe("refused");
        expect(yield* use(outside)).toBe("refused");
        expect(yield* use(revoked)).toBe("refused");
        expect(yield* listedExpiry(idle)).toBeUndefined();
        expect(yield* listedExpiry(revoked)).toBeUndefined();

        // Renewed links still end 30 days after their last use.
        yield* TestClock.adjust("30 days");
        expect(yield* use(used)).toBe("refused");
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("preserves pairing grants after rejecting scopes they do not grant", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });

        const error = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["access:write"],
            requestMetadata,
          )
          .pipe(Effect.flip);

        expect(error._tag).toBe("ServerAuthScopeNotGrantedError");
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).toContain(
          pairingCredential.id,
        );
        expect(yield* serverAuth.listSessions()).toEqual([]);

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
        expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).not.toContain(
          pairingCredential.id,
        );
        const reused = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(
            pairingCredential.credential,
            ["orchestration:read"],
            requestMetadata,
          )
          .pipe(Effect.flip);
        expect(reused._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect.each([
      { label: "omits scope", requestedScopes: undefined },
      {
        label: "requests unsupported permissions alongside a granted one",
        requestedScopes: ["orchestration:read", "access:write"] as const,
      },
    ])("inherits a constrained pairing grant when token exchange $label", ({ requestedScopes }) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read"],
        });

        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          requestedScopes,
          requestMetadata,
        );

        expect(token.scope).toBe("orchestration:read");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "preserves a rejected MCP pairing code for exactly one concurrent lower-access retry",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const pairing = yield* serverAuth.issuePairingCredential({
            scopes: ["orchestration:read"],
          });

          const rejected = yield* Effect.flip(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "full-access"),
          );
          expect(rejected).toMatchObject({
            _tag: "ServerAuthMcpApprovalCodeError",
            reason: "insufficient_scope",
          });

          const retry = Effect.result(
            serverAuth.consumeMcpApprovalCode(pairing.credential, "read-only"),
          );
          const results = yield* Effect.all([retry, retry], { concurrency: "unbounded" });

          expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
          expect(results.filter((result) => result._tag === "Failure")).toMatchObject([
            { failure: { _tag: "ServerAuthMcpApprovalCodeError", reason: "unknown_or_used" } },
          ]);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("spends peer-link pairing codes only for the chosen link access", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairing = yield* serverAuth.issuePairingCredential({
          access: "approval-required",
          purpose: "peer-link",
        });
        expect(pairing.purpose).toBe("peer-link");

        const ordinarySession = yield* serverAuth
          .exchangeBootstrapCredentialForAccessToken(pairing.credential, undefined, requestMetadata)
          .pipe(Effect.flip);
        expect(ordinarySession._tag).toBe("ServerAuthInvalidCredentialError");

        for (const input of [
          { access: "approval-required", peerLink: false },
          { access: "auto", peerLink: true },
        ] as const) {
          const rejected = yield* serverAuth
            .consumeMcpApprovalCode(pairing.credential, input.access, input.peerLink)
            .pipe(Effect.flip);
          expect(rejected._tag).toBe("ServerAuthMcpApprovalCodeError");
        }

        expect(
          yield* serverAuth.consumeMcpApprovalCode(pairing.credential, "approval-required", true),
        ).toBe("approval-required");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("narrows seeded desktop grants to the requested scopes", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
        );
        const session = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(token.access_token),
        );

        expect(token.scope).toBe("orchestration:read");
        expect(session.scopes).toEqual(["orchestration:read"]);
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect(
      "upgrades existing owner tokens and startup links without widening paired or narrowed tokens",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const links = yield* PairingGrantStore.PairingGrantStore;
          const legacyOwnerScopes = [...legacyStandardScopes, AuthRelayConfigureScope];
          // 123 adds plugins:manage to owner grants; 126 adds deploy:operate wherever
          // terminal:operate already is, paired grants included.
          const migratedOwnerScopes = [
            ...legacyOwnerScopes,
            AuthPluginsManageScope,
            AuthDeployOperateScope,
          ];
          const owner = yield* sessions.issue({
            subject: "desktop-bootstrap",
            scopes: legacyStandardScopes,
          });
          const browser = yield* sessions.issue({
            subject: "administrative-bootstrap",
            method: "browser-session-cookie",
            scopes: legacyOwnerScopes,
          });
          const narrowed = yield* sessions.issue({
            subject: "desktop-bootstrap",
            scopes: [AuthOrchestrationReadScope],
          });
          const paired = yield* sessions.issue({
            subject: "one-time-token",
            scopes: legacyOwnerScopes,
          });
          const startup = yield* links.issueOneTimeToken({
            subject: "administrative-bootstrap",
            scopes: legacyOwnerScopes,
          });

          const verifyBearer = (token: string) =>
            auth.authenticateHttpRequest(makeBearerRequest(token));
          expect((yield* verifyBearer(owner.token)).scopes).toEqual(legacyStandardScopes);

          yield* runMigrations();

          expect((yield* verifyBearer(owner.token)).scopes).toEqual([
            ...legacyStandardScopes,
            AuthPluginsManageScope,
            AuthDeployOperateScope,
          ]);
          expect(
            (yield* auth.authenticateHttpRequest(
              makeCookieRequest(sessions.cookieName, browser.token),
            )).scopes,
          ).toEqual(migratedOwnerScopes);
          expect((yield* verifyBearer(narrowed.token)).scopes).toEqual([
            AuthOrchestrationReadScope,
          ]);
          expect((yield* verifyBearer(paired.token)).scopes).toEqual([
            ...legacyOwnerScopes,
            AuthDeployOperateScope,
          ]);
          expect(
            (yield* auth.createBrowserSession(startup.credential, requestMetadata)).response
              .permissions,
          ).toEqual(migratedOwnerScopes);
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth(
              undefined,
              Layer.provideMerge(
                Layer.effectDiscard(runMigrations({ toMigrationInclusive: 122 })),
                NodeSqliteClient.layer({ filename: ":memory:" }),
              ),
            ),
          ),
        ),
    );

    it.effect(
      "migration 123 is idempotent, skips revoked/consumed/malformed/relay-only rows, and upgrades dev token sessions",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const links = yield* PairingGrantStore.PairingGrantStore;
          const sql = yield* SqlClient.SqlClient;
          const legacyOwnerScopes = [...legacyStandardScopes, AuthRelayConfigureScope];
          const legacyOwnerJson = JSON.stringify(legacyOwnerScopes);

          const devParent = yield* sessions.issue({
            subject: "reusable-dev-token",
            scopes: legacyOwnerScopes,
          });
          const devChild = yield* sessions.issue({
            subject: "reusable-dev-token-child",
            scopes: legacyOwnerScopes,
          });
          const relayConfigureOnly = yield* sessions.issue({
            subject: "desktop-bootstrap",
            scopes: [AuthRelayConfigureScope],
          });
          const relayBundle = yield* sessions.issue({
            subject: "desktop-bootstrap",
            scopes: [AuthRelayReadScope, AuthRelayWriteScope, AuthRelayConfigureScope],
          });
          const revokedOwner = yield* sessions.issue({
            subject: "desktop-bootstrap",
            scopes: legacyOwnerScopes,
          });
          yield* sessions.revoke(revokedOwner.sessionId);

          const revokedLink = yield* links.issueOneTimeToken({
            subject: "administrative-bootstrap",
            scopes: legacyOwnerScopes,
          });
          yield* links.revoke(revokedLink.id);
          const consumedLink = yield* links.issueOneTimeToken({
            subject: "administrative-bootstrap",
            scopes: legacyOwnerScopes,
          });
          yield* sql`
            UPDATE auth_pairing_links
            SET consumed_at = '2026-01-01T00:00:00.000Z'
            WHERE id = ${consumedLink.id}
          `;

          // Malformed and empty scopes JSON must not fail or be mutated.
          yield* sql`
            INSERT INTO auth_sessions (
              session_id, subject, scopes, method, issued_at, expires_at
            ) VALUES
              ('empty-scopes-session', 'desktop-bootstrap', '', 'bearer-access-token', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'),
              ('invalid-json-session', 'desktop-bootstrap', '{not-json', 'bearer-access-token', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')
          `;
          yield* sql`
            INSERT INTO auth_pairing_links (
              id, credential, method, scopes, subject, created_at, expires_at
            ) VALUES
              ('empty-scopes-link', 'cred-empty', 'one-time-token', '', 'administrative-bootstrap', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'),
              ('invalid-json-link', 'cred-invalid', 'one-time-token', '{not-json', 'administrative-bootstrap', '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')
          `;

          // Run migration 123 twice to verify idempotency.
          yield* runMigrations();
          yield* migration123;

          const verifyBearer = (token: string) =>
            auth.authenticateHttpRequest(makeBearerRequest(token));
          const migratedOwnerScopes = [
            ...legacyOwnerScopes,
            AuthPluginsManageScope,
            AuthDeployOperateScope,
          ];
          expect((yield* verifyBearer(devParent.token)).scopes).toEqual(migratedOwnerScopes);
          expect((yield* verifyBearer(devChild.token)).scopes).toEqual(migratedOwnerScopes);
          expect((yield* verifyBearer(relayConfigureOnly.token)).scopes).toEqual([
            AuthRelayConfigureScope,
          ]);
          expect((yield* verifyBearer(relayBundle.token)).scopes).toEqual([
            AuthRelayReadScope,
            AuthRelayWriteScope,
            AuthRelayConfigureScope,
          ]);

          const sessionScopes = (id: string) =>
            sql<{ readonly scopes: string }>`
              SELECT scopes FROM auth_sessions WHERE session_id = ${id}
            `.pipe(Effect.map((rows) => rows[0]?.scopes));
          const linkScopes = (id: string) =>
            sql<{ readonly scopes: string }>`
              SELECT scopes FROM auth_pairing_links WHERE id = ${id}
            `.pipe(Effect.map((rows) => rows[0]?.scopes));

          expect(yield* sessionScopes(revokedOwner.sessionId)).toBe(legacyOwnerJson);
          expect(yield* sessionScopes("empty-scopes-session")).toBe("");
          expect(yield* sessionScopes("invalid-json-session")).toBe("{not-json");
          expect(yield* linkScopes(revokedLink.id)).toBe(legacyOwnerJson);
          expect(yield* linkScopes(consumedLink.id)).toBe(legacyOwnerJson);
          expect(yield* linkScopes("empty-scopes-link")).toBe("");
          expect(yield* linkScopes("invalid-json-link")).toBe("{not-json");
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth(
              undefined,
              Layer.provideMerge(
                Layer.effectDiscard(runMigrations({ toMigrationInclusive: 122 })),
                NodeSqliteClient.layer({ filename: ":memory:" }),
              ),
            ),
          ),
        ),
    );

    it.effect("migration 123 safely skips NULL scopes rows", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TABLE auth_sessions (
            session_id TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            scopes TEXT,
            revoked_at TEXT
          )
        `;
        yield* sql`
          CREATE TABLE auth_pairing_links (
            id TEXT PRIMARY KEY,
            subject TEXT NOT NULL,
            scopes TEXT,
            consumed_at TEXT,
            revoked_at TEXT
          )
        `;
        yield* sql`
          INSERT INTO auth_sessions (session_id, subject, scopes, revoked_at)
          VALUES ('null-session', 'desktop-bootstrap', NULL, NULL)
        `;
        yield* sql`
          INSERT INTO auth_pairing_links (id, subject, scopes, consumed_at, revoked_at)
          VALUES ('null-link', 'administrative-bootstrap', NULL, NULL, NULL)
        `;

        yield* migration123;
        yield* migration123;

        const sessionRows = yield* sql<{ readonly scopes: string | null }>`
          SELECT scopes FROM auth_sessions WHERE session_id = 'null-session'
        `;
        const linkRows = yield* sql<{ readonly scopes: string | null }>`
          SELECT scopes FROM auth_pairing_links WHERE id = 'null-link'
        `;
        expect(sessionRows[0]?.scopes).toBeNull();
        expect(linkRows[0]?.scopes).toBeNull();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );

    it.effect("rotates desktop bearer sessions without accumulating authorized clients", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const browser = yield* serverAuth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const browserSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, browser.sessionToken),
        );
        const staleSessions = yield* Effect.forEach([1, 2, 3], () =>
          sessions.issue({ subject: "desktop-bootstrap", method: "bearer-access-token" }),
        );
        const pairing = yield* serverAuth.issuePairingCredential();
        const paired = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          pairing.credential,
          undefined,
          { ...requestMetadata, label: "p0code Desktop" },
        );
        const first = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );
        const firstSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(first.access_token),
        );
        const second = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );

        const active = yield* serverAuth.listSessions();
        const firstError = yield* serverAuth
          .authenticateHttpRequest(makeBearerRequest(first.access_token))
          .pipe(Effect.flip);
        const secondSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(second.access_token),
        );

        expect(secondSession.scopes).toEqual(AuthAdministrativeClientScopes);
        expect(active).toHaveLength(3);
        expect(active.map((entry) => entry.sessionId)).toContain(browserSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).toContain(secondSession.sessionId);
        expect(active.map((entry) => entry.sessionId)).not.toContain(firstSession.sessionId);
        expect(firstError._tag).toBe("ServerAuthInvalidCredentialError");
        for (const stale of staleSessions) {
          const error = yield* sessions.verify(stale.token).pipe(Effect.flip);
          expect(error._tag).toBe("SessionTokenRevokedError");
        }
        const pairedSession = yield* serverAuth.authenticateHttpRequest(
          makeBearerRequest(paired.access_token),
        );
        expect(pairedSession.subject).toBe("one-time-token");
        expect(pairedSession.scopes).not.toContain(AuthPluginsManageScope);
        expect(active.map((entry) => entry.sessionId)).toContain(pairedSession.sessionId);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
        ),
      ),
    );

    it.effect("issues startup pairing URLs that bootstrap administrative sessions", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
        const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
        const listedPairingLinks = yield* serverAuth.listPairingLinks();
        expect(token).toBeTruthy();
        expect(
          listedPairingLinks.some(
            (pairingLink) => pairingLink.subject === "administrative-bootstrap",
          ),
        ).toBe(false);

        const exchanged = yield* serverAuth.createBrowserSession(token ?? "", requestMetadata);
        const verified = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
        );

        expect(verified.scopes).toEqual(AuthAdministrativeClientScopes);
        expect(verified.subject).toBe("administrative-bootstrap");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "lists pairing links and revokes other sessions while keeping the administrative session",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;

          const administrativeExchange = yield* serverAuth.createBrowserSession(
            "desktop-bootstrap-token",
            requestMetadata,
          );
          const administrativeSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, administrativeExchange.sessionToken),
          );
          const pairingCredential = yield* serverAuth.issuePairingCredential({
            label: "Julius iPhone",
          });
          const listedPairingLinks = yield* serverAuth.listPairingLinks();
          const clientExchange = yield* serverAuth.createBrowserSession(
            pairingCredential.credential,
            {
              ...requestMetadata,
              deviceType: "mobile",
              os: "iOS",
              browser: "Safari",
              ipAddress: "192.168.1.88",
            },
          );
          const clientSession = yield* serverAuth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, clientExchange.sessionToken),
          );
          const clientsBeforeRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          const unspentCode = yield* serverAuth.issuePairingCredential({ label: "unspent" });
          const unspentApproval = yield* serverAuth.issuePairingCredential({
            access: "read-only",
          });
          const revokedCount = yield* serverAuth.revokeOtherClientSessions(
            administrativeSession.sessionId,
          );
          const clientsAfterRevoke = yield* serverAuth.listClientSessions(
            administrativeSession.sessionId,
          );
          expect(
            (yield* serverAuth
              .createBrowserSession(unspentCode.credential, requestMetadata)
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");
          expect(
            (yield* serverAuth
              .consumeMcpApprovalCode(unspentApproval.credential, "read-only")
              .pipe(Effect.exit))._tag,
          ).toBe("Failure");

          expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
          expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
            "Julius iPhone",
          );
          expect(clientsBeforeRevoke).toHaveLength(2);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === administrativeSession.sessionId)
              ?.current,
          ).toBe(true);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)
              ?.current,
          ).toBe(false);
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .label,
          ).toBe("Julius iPhone");
          expect(
            clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
              .deviceType,
          ).toBe("mobile");
          expect(revokedCount).toBe(1);
          expect(clientsAfterRevoke).toHaveLength(1);
          expect(clientsAfterRevoke[0]?.sessionId).toBe(administrativeSession.sessionId);
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth({
              desktopBootstrapToken: "desktop-bootstrap-token",
            }),
          ),
        ),
    );

    it.effect("revokes both outstanding plugin links and exchanged proof-bound sessions", () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const proof = { proofKeyThumbprint: "test-key" };
        const options = { ...proof, subject: "plugin:example" };
        const first = yield* auth.createPairingLink(options);
        const second = yield* auth.createPairingLink(options);
        const other = yield* auth.createPairingLink({ ...options, subject: "plugin:other" });
        const exchange = (credential: string) =>
          auth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            requestMetadata,
            proof,
          );
        yield* exchange(first.credential);
        expect(yield* auth.listSessions()).toHaveLength(1);
        yield* auth.revokePluginAccess("example");
        expect(yield* auth.listSessions()).toHaveLength(0);
        yield* exchange(second.credential).pipe(Effect.flip);
        yield* exchange(other.credential);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("issues no session to an exchange that revoking all others overtook", () =>
      Effect.gen(function* () {
        const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
        let afterSpend: Effect.Effect<void> = Effect.void;
        const serverAuth = yield* EnvironmentAuth.make.pipe(
          Effect.provideService(PairingGrantStore.PairingGrantStore, {
            ...pairingLinks,
            consume: (credential, input) =>
              pairingLinks.consume(credential, input).pipe(Effect.tap(() => afterSpend)),
          }),
          Effect.provide(
            Layer.merge(
              ManagedPolicy.layerTest(),
              ServerSecretStore.layer.pipe(Layer.provideMerge(layerServerConfig())),
            ),
          ),
        );
        const owner = yield* serverAuth.issueSession();
        const succeeded = { onFailure: () => false, onSuccess: () => true };
        const exchanges = [
          (credential: string) =>
            serverAuth
              .createBrowserSession(credential, requestMetadata)
              .pipe(Effect.match(succeeded)),
          (credential: string) =>
            serverAuth
              .exchangeBootstrapCredentialForAccessToken(credential, undefined, requestMetadata)
              .pipe(Effect.match(succeeded)),
        ];
        for (const exchange of exchanges) {
          const pairing = yield* serverAuth.issuePairingCredential();
          afterSpend = serverAuth.revokeOtherClientSessions(owner.sessionId).pipe(Effect.orDie);
          const exchanged = yield* exchange(pairing.credential);
          afterSpend = Effect.void;

          expect(exchanged).toBe(false);
          expect((yield* serverAuth.listSessions()).map((session) => session.sessionId)).toEqual([
            owner.sessionId,
          ]);
        }
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("accepts cookie sessions on socket upgrades only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const upgrade = (headers: Record<string, string>) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              url: "/ws",
              cookies: { [sessions.cookieName]: exchanged.sessionToken },
              headers: { host: "192.168.1.50:3773", ...headers },
            } as never,
            "rpc",
          );

        yield* upgrade({ origin: "http://192.168.1.50:3773" });
        yield* upgrade({
          origin: "https://box.tail1234.ts.net",
          "x-forwarded-host": "box.tail1234.ts.net",
        });
        yield* upgrade({ origin: "t3code://app" });
        yield* upgrade({ origin: "http://localhost:5733" });
        yield* upgrade({});

        const otherPort = yield* Effect.flip(upgrade({ origin: "http://192.168.1.50:8080" }));
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const opaque = yield* Effect.flip(upgrade({ origin: "null" }));
        expect(opaque._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            host: "192.168.1.50",
            devUrl: new URL("http://localhost:5733"),
          }),
        ),
      ),
    );

    it.effect("accepts cookie sessions on HTTP requests only from the app's own origins", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const pairing = yield* serverAuth.issuePairingCredential();
        const exchanged = yield* serverAuth.createBrowserSession(
          pairing.credential,
          requestMetadata,
        );
        const post = (headers: Record<string, string>) =>
          serverAuth.authenticateHttpRequest({
            cookies: { [sessions.cookieName]: exchanged.sessionToken },
            headers: { host: "localhost:13773", ...headers },
          } as never);

        yield* post({ origin: "http://192.168.1.50:5733", "sec-fetch-site": "same-origin" });
        const session = yield* post({ origin: "http://localhost:13773" });
        // A client learns which session is its own, to tell its answers from another client's.
        const own = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:13773" },
        } as never);
        expect(own.sessionId).toBe(session.sessionId);

        const otherPort = yield* Effect.flip(
          post({ origin: "http://localhost:3000", "sec-fetch-site": "same-site" }),
        );
        expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
        const state = yield* serverAuth.getSessionState({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", origin: "http://localhost:3000" },
        } as never);
        expect(state.authenticated).toBe(false);
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
    );

    it.effect.each(["Bearer"])(
      "accepts %s for HTTP and socket upgrades regardless of page origin",
      (scheme) =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const bearer = yield* serverAuth.issueSession();
          const request = {
            url: "/ws",
            cookies: {},
            headers: {
              host: "192.168.1.50:3773",
              origin: "http://192.168.1.50:8080",
              authorization: `${scheme} ${bearer.token}`,
            },
          } as never;
          const verified = yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
          expect(verified.sessionId).toBe(bearer.sessionId);
          expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBe(
            bearer.sessionId,
          );
        }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect("binds a DPoP session's RPC socket ticket to its proof key", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const other = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const host = "192.168.1.50:3773";
        const socketUrl = `http://${host}/ws`;
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const upgrade = (ticket: string, use: "rpc" | "media", proof?: string) =>
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              url: `/ws?orchestrationProtocol=2&wsTicket=${ticket}${proof ? `&dpop=${proof}` : ""}`,
              cookies: {},
              headers: { host },
            } as never,
            use,
          );

        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const bare = yield* Effect.flip(upgrade(Redacted.value(rpc.ticket), "rpc"));
        expect(bare._tag).toBe("ServerAuthInvalidCredentialError");
        const signed = yield* upgrade(
          Redacted.value(rpc.ticket),
          "rpc",
          key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
        );
        expect(signed.sessionId).toBe(session.sessionId);

        const wrongKey = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "rpc",
            other.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
        const onMedia = yield* Effect.flip(
          upgrade(
            Redacted.value(rpc.ticket),
            "media",
            key.sign({ method: "GET", url: socketUrl, token: Redacted.value(rpc.ticket), iat }),
          ),
        );
        expect(onMedia._tag).toBe("ServerAuthInvalidCredentialError");

        const media = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
        expect((yield* upgrade(Redacted.value(media.ticket), "media")).sessionId).toBe(
          session.sessionId,
        );
        const mediaOnRpc = yield* Effect.flip(upgrade(Redacted.value(media.ticket), "rpc"));
        expect(mediaOnRpc._tag).toBe("ServerAuthInvalidCredentialError");

        // Clients that predate ticket binding still connect with the unbound ticket they mint.
        const legacy = yield* serverAuth.issueWebSocketTicket(session);
        expect((yield* upgrade(Redacted.value(legacy.ticket), "rpc")).sessionId).toBe(
          session.sessionId,
        );
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect.each(["DPoP"])("accepts %s for a proof-bound HTTP request", (scheme) =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const { access_token: token } = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const request = {
          method: "GET",
          url: "/api/auth/session",
          cookies: {},
          headers: {
            host: "192.168.1.50:3773",
            authorization: `${scheme} ${token}`,
            dpop: key.sign({
              method: "GET",
              url: "http://192.168.1.50:3773/api/auth/session",
              token,
              iat,
            }),
          },
        } as never;
        expect((yield* serverAuth.authenticateHttpRequest(request)).sessionId).toBeTypeOf("string");
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("rejects a replayed proof on a bound RPC socket ticket", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          ["orchestration:read"],
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        const session = yield* sessions.verify(exchanged.access_token);
        const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const request = {
          method: "GET",
          url: `/ws?wsTicket=${Redacted.value(rpc.ticket)}&dpop=${key.sign({
            method: "GET",
            url: "http://192.168.1.50:3773/ws",
            token: Redacted.value(rpc.ticket),
            iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
          })}`,
          cookies: {},
          headers: { host: "192.168.1.50:3773" },
        } as never;

        yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
        const replayed = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(request, "rpc"),
        );
        expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");
        if (replayed._tag === "ServerAuthInvalidCredentialError") {
          expect(replayed.dpopFailureReason).toBe("replay");
        }
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
    );

    it.effect("trusts sessions p0d forwards only with its internal token", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        // @effect-diagnostics-next-line processEnvInEffect:off -- the layer removes it at startup.
        expect(process.env.P0D_INTERNAL_TOKEN).toBeUndefined();
        const issued = yield* sessions.issue({
          subject: "p0d-client",
          scopes: ["orchestration:read"],
        });
        const forwarded = (token: string, sessionId: string) =>
          ({
            cookies: {},
            headers: { "x-p0d-internal-token": token, "x-p0d-session-id": sessionId },
          }) as unknown as Parameters<
            EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
          >[0];

        const session = yield* serverAuth.authenticateHttpRequest(
          forwarded("p0d-secret", issued.sessionId),
        );
        expect(session.sessionId).toBe(issued.sessionId);
        expect(session.scopes).toEqual(["orchestration:read"]);
        const wrongToken = yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(forwarded("guess", issued.sessionId), "rpc"),
        );
        expect(wrongToken._tag).toBe("ServerAuthInvalidCredentialError");
        yield* sessions.revoke(issued.sessionId);
        const revoked = yield* Effect.flip(
          serverAuth.authenticateHttpRequest(forwarded("p0d-secret", issued.sessionId)),
        );
        expect(revoked._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth().pipe(
            Layer.provide(
              Layer.effectDiscard(
                Effect.sync(() => {
                  // @effect-diagnostics-next-line processEnvInEffect:off -- p0d passes the token this way.
                  process.env.P0D_INTERNAL_TOKEN = "p0d-secret";
                }),
              ),
            ),
          ),
        ),
      ),
    );
  },
);
