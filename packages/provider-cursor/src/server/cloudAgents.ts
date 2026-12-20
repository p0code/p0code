import {
  CloudAgentId,
  CloudAgentOperationError,
  CloudAgentRunId,
  ProviderSetupError,
} from "@t3tools/contracts";
import type {
  ProviderCloudAgentDetail,
  ProviderCloudAgentSummary,
  ProviderCloudAgents,
} from "@t3tools/provider-core/server/cloudAgents";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const MeResponse = Schema.Struct({
  apiKeyName: Schema.String,
  createdAt: Schema.String,
  userId: Schema.optionalKey(Schema.Number),
  userEmail: Schema.optionalKey(Schema.String),
});

const AgentResponse = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  status: Schema.String,
  repos: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        startingRef: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  autoCreatePR: Schema.optionalKey(Schema.Boolean),
  url: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  latestRunId: Schema.optionalKey(Schema.String),
});
type AgentResponse = typeof AgentResponse.Type;

const RunResponse = Schema.Struct({
  id: Schema.String,
  agentId: Schema.optionalKey(Schema.String),
  status: Schema.String,
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Number),
  result: Schema.optionalKey(Schema.String),
  git: Schema.optionalKey(
    Schema.Struct({
      branches: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            repoUrl: Schema.String,
            branch: Schema.optionalKey(Schema.String),
            prUrl: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
});
type RunResponse = typeof RunResponse.Type;

const AgentListResponse = Schema.Struct({
  items: Schema.Array(AgentResponse),
  nextCursor: Schema.optionalKey(Schema.String),
});

const CreateAgentResponse = Schema.Struct({
  agent: AgentResponse,
  run: Schema.optionalKey(RunResponse),
});

const CreateRunResponse = Schema.Struct({
  run: RunResponse,
});

const ApiErrorEnvelope = Schema.Struct({
  error: Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
});
const decodeApiError = Schema.decodeUnknownOption(ApiErrorEnvelope);

export interface CursorCloudAgentsOptions {
  /** Reads this instance's current credential, so a sign-in change is seen on the next call. */
  readonly getApiKey: Effect.Effect<string, ProviderSetupError>;
  readonly baseUrl?: string | undefined;
}

const textEncoder = new TextEncoder();

/**
 * Cursor Cloud Agents API v1 (https://api.cursor.com): launch, list, status
 * and follow-up for agents hosted by Cursor, authenticated with the
 * instance's own Cursor API key.
 */
export const makeCursorCloudAgents = Effect.fn("makeCursorCloudAgents")(function* (
  options: CursorCloudAgentsOptions,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const baseUrl = (
    options.baseUrl ??
    (yield* Config.String("CURSOR_BACKEND_URL").pipe(
      Config.withDefault("https://api.cursor.com"),
      Effect.orDie,
    ))
  ).replace(/\/$/, "");

  const isCloudAgentOperationError = Schema.is(CloudAgentOperationError);
  const isProviderSetupError = Schema.is(ProviderSetupError);
  const toOperationError = (operation: string) => (cause: unknown) => {
    if (isCloudAgentOperationError(cause)) return cause;
    if (isProviderSetupError(cause)) {
      return new CloudAgentOperationError({
        operation,
        reason: "unauthenticated",
        detail: cause.detail,
        cause,
      });
    }
    return new CloudAgentOperationError({
      operation,
      reason: "provider-error",
      detail: "The Cursor cloud agents request failed.",
      cause,
    });
  };

  const requestWithKey = Effect.fn("CursorCloudAgents.requestWithKey")(function* <A>(
    operation: string,
    apiKey: string,
    decode: Schema.Codec<A, unknown>,
    makeRequest: (apiKey: string) => HttpClientRequest.HttpClientRequest,
  ) {
    const response = yield* httpClient.execute(makeRequest(apiKey)).pipe(
      Effect.mapError(toOperationError(operation)),
      Effect.timeoutOrElse({
        duration: Duration.seconds(30),
        orElse: () =>
          Effect.fail(
            new CloudAgentOperationError({
              operation,
              reason: "provider-error",
              detail: "The Cursor cloud agents request timed out.",
            }),
          ),
      }),
    );
    if (response.status < 200 || response.status >= 300) {
      const body: unknown = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      const parsed = decodeApiError(body);
      const code = Option.isSome(parsed) ? parsed.value.error.code : undefined;
      const reason =
        response.status === 401 || response.status === 403
          ? "unauthenticated"
          : response.status === 404
            ? "not-found"
            : "provider-error";
      const detail =
        reason === "unauthenticated"
          ? "Cursor rejected this instance's sign-in for cloud agents. Sign in again or check the account's plan."
          : reason === "not-found"
            ? "Cursor could not find that cloud agent for this account."
            : code !== undefined && /^[a-z][a-z0-9_]*$/u.test(code)
              ? `Cursor cloud agents request failed (${code}).`
              : "The Cursor cloud agents request failed.";
      return yield* new CloudAgentOperationError({
        operation,
        reason,
        detail,
        status: response.status,
      });
    }
    return yield* HttpClientResponse.schemaBodyJson(decode)(response).pipe(
      Effect.mapError(toOperationError(operation)),
    );
  });

  // Re-evaluated for every RPC. A sign-in change cannot switch credentials
  // between /me and an agent request, including a multi-request status read.
  return Effect.gen(function* () {
    const getApiKey = yield* Effect.cached(options.getApiKey);
    const request = Effect.fn("CursorCloudAgents.request")(function* <A>(
      operation: string,
      decode: Schema.Codec<A, unknown>,
      makeRequest: (apiKey: string) => HttpClientRequest.HttpClientRequest,
    ) {
      const apiKey = yield* getApiKey.pipe(Effect.mapError(toOperationError(operation)));
      return yield* requestWithKey(operation, apiKey, decode, makeRequest);
    });

    const summaryOf = (agent: AgentResponse, run?: RunResponse): ProviderCloudAgentSummary => {
      const latestRunId = agent.latestRunId ?? run?.id;
      return {
        id: CloudAgentId.make(agent.id),
        ...(agent.name ? { name: agent.name } : {}),
        status: agent.status,
        ...(latestRunId ? { latestRunId: CloudAgentRunId.make(latestRunId) } : {}),
        ...(run ? { runStatus: run.status } : {}),
        ...(agent.url ? { url: agent.url } : {}),
        ...(agent.createdAt ? { createdAt: agent.createdAt } : {}),
        ...(agent.updatedAt ? { updatedAt: agent.updatedAt } : {}),
      };
    };

    const resolveAccount = Effect.fn("CursorCloudAgents.resolveAccount")(function* () {
      const apiKey = yield* getApiKey.pipe(Effect.mapError(toOperationError("resolveAccount")));
      const me = yield* requestWithKey("resolveAccount", apiKey, MeResponse, (key) =>
        HttpClientRequest.get(`${baseUrl}/v1/me`).pipe(HttpClientRequest.bearerToken(key)),
      ).pipe(
        // Enterprise teams can block account labels (403) while the agents API still works;
        // the credential fingerprint below still locks agents to this instance's account.
        Effect.catchIf(
          (cause): cause is CloudAgentOperationError =>
            isCloudAgentOperationError(cause) && cause.status === 403,
          () => Effect.succeed(null),
        ),
      );
      const email = me?.userEmail?.trim() || undefined;
      const subject =
        me?.userId !== undefined
          ? `cursor-user:${me.userId}`
          : email !== undefined
            ? `cursor-email:${email.toLowerCase()}`
            : `cursor-api-key:${apiKey}`;
      const accountKey = yield* digest
        .digestHex(Digest.sha256, textEncoder.encode(subject))
        .pipe(Effect.mapError(toOperationError("resolveAccount")));
      return {
        accountKey,
        accountLabel: email ?? (me?.apiKeyName.trim() || "Cursor API key"),
      };
    });

    const launch: ProviderCloudAgents["launch"] = Effect.fn("CursorCloudAgents.launch")(
      function* (input) {
        const body: Record<string, unknown> = {
          prompt: { text: input.prompt },
          ...(input.name ? { name: input.name } : {}),
          ...(input.modelId ? { model: { id: input.modelId } } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
          ...(input.autoCreatePR !== undefined ? { autoCreatePR: input.autoCreatePR } : {}),
          ...(input.workOnCurrentBranch !== undefined
            ? { workOnCurrentBranch: input.workOnCurrentBranch }
            : {}),
          ...(input.repositories && input.repositories.length > 0
            ? {
                repos: input.repositories.map((repository) => ({
                  url: repository.url,
                  ...(repository.startingRef ? { startingRef: repository.startingRef } : {}),
                })),
              }
            : {}),
        };
        const created = yield* request("launch", CreateAgentResponse, (apiKey) =>
          HttpClientRequest.post(`${baseUrl}/v1/agents`).pipe(
            HttpClientRequest.bearerToken(apiKey),
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        );
        return summaryOf(created.agent, created.run);
      },
    );

    const list: ProviderCloudAgents["list"] = Effect.fn("CursorCloudAgents.list")(
      function* (input) {
        const query = new URLSearchParams({
          limit: String(input.limit ?? 20),
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
        const result = yield* request("list", AgentListResponse, (apiKey) =>
          HttpClientRequest.get(`${baseUrl}/v1/agents?${query.toString()}`).pipe(
            HttpClientRequest.bearerToken(apiKey),
          ),
        );
        return {
          agents: result.items.map((agent) => summaryOf(agent)),
          ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
        };
      },
    );

    const get: ProviderCloudAgents["get"] = Effect.fn("CursorCloudAgents.get")(function* (agentId) {
      const agent = yield* request("get", AgentResponse, (apiKey) =>
        HttpClientRequest.get(`${baseUrl}/v1/agents/${encodeURIComponent(agentId)}`).pipe(
          HttpClientRequest.bearerToken(apiKey),
        ),
      );
      const latestRunId = agent.latestRunId;
      const run =
        latestRunId !== undefined
          ? yield* request("get", RunResponse, (apiKey) =>
              HttpClientRequest.get(
                `${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(latestRunId)}`,
              ).pipe(HttpClientRequest.bearerToken(apiKey)),
            )
          : undefined;
      const detail: ProviderCloudAgentDetail = {
        ...summaryOf(agent, run),
        ...(run?.result !== undefined ? { result: run.result } : {}),
        ...(run?.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
        ...(run?.git?.branches !== undefined ? { branches: run.git.branches } : {}),
        ...(agent.repos !== undefined
          ? {
              repositories: agent.repos.map((repository) => ({
                url: repository.url,
                ...(repository.startingRef ? { startingRef: repository.startingRef } : {}),
              })),
            }
          : {}),
        ...(agent.autoCreatePR !== undefined ? { autoCreatePR: agent.autoCreatePR } : {}),
      };
      return detail;
    });

    const followUp: ProviderCloudAgents["followUp"] = Effect.fn("CursorCloudAgents.followUp")(
      function* (input) {
        const body: Record<string, unknown> = {
          prompt: { text: input.prompt },
          ...(input.mode ? { mode: input.mode } : {}),
        };
        const created = yield* request("followUp", CreateRunResponse, (apiKey) =>
          HttpClientRequest.post(
            `${baseUrl}/v1/agents/${encodeURIComponent(input.agentId)}/runs`,
          ).pipe(HttpClientRequest.bearerToken(apiKey), HttpClientRequest.bodyJsonUnsafe(body)),
        );
        return {
          runId: CloudAgentRunId.make(created.run.id),
          runStatus: created.run.status,
        };
      },
    );

    return {
      resolveAccount,
      launch,
      list,
      get,
      followUp,
    } satisfies ProviderCloudAgents;
  });
});
