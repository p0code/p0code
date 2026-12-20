import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CloudAgentId,
  CloudAgentOperationError,
  ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeCursorCloudAgents } from "./cloudAgents.ts";

const AGENT = {
  id: "bc-00000000-0000-0000-0000-000000000001",
  name: "Add README",
  status: "ACTIVE",
  env: { type: "cloud" },
  repos: [{ url: "https://github.com/org/repo", startingRef: "main" }],
  autoCreatePR: true,
  url: "https://cursor.com/agents/bc-00000000-0000-0000-0000-000000000001",
  createdAt: "2026-04-13T18:30:00.000Z",
  updatedAt: "2026-04-13T18:30:00.000Z",
  latestRunId: "run-00000000-0000-0000-0000-000000000001",
};

const RUN_FINISHED = {
  id: "run-00000000-0000-0000-0000-000000000001",
  agentId: AGENT.id,
  status: "FINISHED",
  createdAt: "2026-04-13T18:30:00.000Z",
  updatedAt: "2026-04-13T18:45:00.000Z",
  durationMs: 12357,
  result: "Added README.md.",
  git: {
    branches: [
      {
        repoUrl: "github.com/org/repo",
        branch: "cursor/add-readme-a1b2",
        prUrl: "https://github.com/org/repo/pull/123",
      },
    ],
  },
};

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const isCloudAgentOperationError = Schema.is(CloudAgentOperationError);

const makeClient = (seen: Array<SeenRequest>, meStatus = 200) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const body: unknown =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      seen.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body,
      });
      const url = new URL(request.url);
      const respond = (status: number, payload: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json(payload, { status }));
      if (url.pathname === "/v1/me") {
        return meStatus === 200
          ? respond(200, {
              apiKeyName: "test-key",
              createdAt: "2026-01-01T00:00:00.000Z",
              userId: 42,
              userEmail: "cursor@example.com",
            })
          : respond(meStatus, { error: { code: "feature_unavailable" } });
      }
      if (url.pathname === "/v1/agents" && request.method === "POST") {
        return respond(200, {
          agent: AGENT,
          run: { ...RUN_FINISHED, status: "CREATING", result: undefined },
        });
      }
      if (url.pathname === "/v1/agents" && request.method === "GET") {
        return respond(200, { items: [AGENT], nextCursor: "bc-next" });
      }
      if (url.pathname === `/v1/agents/${AGENT.id}`) return respond(200, AGENT);
      if (url.pathname === `/v1/agents/${AGENT.id}/runs/${RUN_FINISHED.id}`) {
        return respond(200, RUN_FINISHED);
      }
      if (url.pathname === `/v1/agents/${AGENT.id}/runs` && request.method === "POST") {
        return respond(200, {
          run: {
            id: "run-00000000-0000-0000-0000-000000000002",
            agentId: AGENT.id,
            status: "CREATING",
          },
        });
      }
      return respond(404, { error: { code: "agent_not_found" } });
    }),
  );

const makeCloudAgents = (seen: Array<SeenRequest>, meStatus = 200) =>
  makeCursorCloudAgents({
    getApiKey: Effect.succeed("test-api-key"),
    baseUrl: "https://api.cursor.com",
  }).pipe(
    Effect.flatten,
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, makeClient(seen, meStatus)),
        NodeCrypto.layer,
      ),
    ),
  );

describe("Cursor cloud agents", () => {
  it.effect("pins credentials for one operation and re-reads them for the next", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      let active = "first";
      const open = yield* makeCursorCloudAgents({
        getApiKey: Effect.sync(() => active),
        baseUrl: "https://api.cursor.com",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, makeClient(seen)), NodeCrypto.layer),
        ),
      );
      const client = yield* open;
      yield* client.resolveAccount();
      active = "second";
      yield* client.get(CloudAgentId.make(AGENT.id));
      yield* (yield* open).resolveAccount();
      assert.deepStrictEqual(
        seen.map((request) => request.authorization),
        ["Bearer first", "Bearer first", "Bearer first", "Bearer second"],
      );
    }),
  );
  it.effect("resolves the account fingerprint and label from /v1/me", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen);
      const account = yield* agents.resolveAccount();
      assert.strictEqual(account.accountLabel, "cursor@example.com");
      assert.lengthOf(account.accountKey, 64);
      assert.notInclude(account.accountKey, "cursor@example.com");
      assert.strictEqual(seen[0]?.url, "https://api.cursor.com/v1/me");
      assert.strictEqual(seen[0]?.authorization, "Bearer test-api-key");
    }),
  );

  it.effect("falls back to the credential fingerprint when /v1/me is blocked", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen, 403);
      const account = yield* agents.resolveAccount();
      assert.strictEqual(account.accountLabel, "Cursor API key");
      assert.lengthOf(account.accountKey, 64);
    }),
  );

  it.effect("launches with the v1 create shape", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen);
      const launched = yield* agents.launch({
        prompt: "Add a README",
        modelId: "composer-2",
        autoCreatePR: true,
        repositories: [{ url: "https://github.com/org/repo", startingRef: "main" }],
      });
      assert.strictEqual(launched.id, CloudAgentId.make(AGENT.id));
      assert.strictEqual(launched.runStatus, "CREATING");
      const post = seen.find((request) => request.method === "POST");
      assert.strictEqual(post?.url, "https://api.cursor.com/v1/agents");
      assert.deepStrictEqual(post?.body, {
        prompt: { text: "Add a README" },
        model: { id: "composer-2" },
        autoCreatePR: true,
        repos: [{ url: "https://github.com/org/repo", startingRef: "main" }],
      });
    }),
  );

  it.effect("lists agents with pagination cursor", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen);
      const result = yield* agents.list({ limit: 20, cursor: "bc-prev" });
      assert.lengthOf(result.agents, 1);
      assert.strictEqual(result.nextCursor, "bc-next");
      assert.include(seen[0]?.url ?? "", "cursor=bc-prev");
    }),
  );

  it.effect("reads agent status from its latest run", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen);
      const detail = yield* agents.get(CloudAgentId.make(AGENT.id));
      assert.strictEqual(detail.runStatus, "FINISHED");
      assert.strictEqual(detail.result, "Added README.md.");
      assert.strictEqual(detail.durationMs, 12357);
      assert.deepStrictEqual(detail.branches, RUN_FINISHED.git.branches);
      assert.deepStrictEqual(detail.repositories, AGENT.repos);
    }),
  );

  it.effect("sends a follow-up as a new run", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen);
      const result = yield* agents.followUp({
        agentId: CloudAgentId.make(AGENT.id),
        prompt: "Also add troubleshooting",
      });
      assert.strictEqual(result.runStatus, "CREATING");
      const post = seen.find((request) => request.url.endsWith("/runs"));
      assert.deepStrictEqual(post?.body, { prompt: { text: "Also add troubleshooting" } });
    }),
  );

  it.effect("maps a rejected credential to unauthenticated without leaking payloads", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCloudAgents(seen, 401);
      const result = yield* agents.resolveAccount().pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) {
        const error = Cause.squash(result.cause);
        expect(error).toMatchObject({ reason: "unauthenticated", status: 401 });
        if (isCloudAgentOperationError(error)) {
          assert.notInclude(error.message, "test-api-key");
        }
      }
    }),
  );

  it.effect("maps a missing credential to unauthenticated before any request", () =>
    Effect.gen(function* () {
      const seen: Array<SeenRequest> = [];
      const agents = yield* makeCursorCloudAgents({
        getApiKey: Effect.fail(
          new ProviderSetupError({
            instanceId: ProviderInstanceId.make("cursor-instance"),
            operation: "credentials",
            detail: "Sign in first.",
          }),
        ),
        baseUrl: "https://api.cursor.com",
      }).pipe(
        Effect.flatten,
        Effect.provide(
          Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, makeClient(seen)), NodeCrypto.layer),
        ),
      );
      const result = yield* agents.launch({ prompt: "Hi" }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) {
        expect(Cause.squash(result.cause)).toMatchObject({ reason: "unauthenticated" });
      }
      assert.deepStrictEqual(seen, []);
    }),
  );
});
