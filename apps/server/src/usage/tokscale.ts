import {
  PluginOperationError,
  type TokscaleUsage,
  type TokscaleUsageInput,
  type UsageBucket,
  type UsageModelFilter,
  UsageDay,
  UsageProviderKind,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse, HttpIncomingMessage } from "effect/http";
import type { PluginHost } from "../plugins/PluginHost.ts";

import { keepsUsageRecord, resolveModelAliases } from "./usageAggregation.ts";

const pluginId = "tokscale-auto-publish";
const origin = "https://tokscale.ai";
const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    signedIn: Schema.Boolean,
    account: Schema.NullOr(Schema.String),
    config: Schema.Struct({ apiUrl: Schema.String, autoPublish: Schema.Boolean }),
    lastRun: Schema.NullOr(Schema.Struct({ at: Schema.String, ok: Schema.Boolean })),
  }),
);

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const parts = {
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
  reasoning: count,
};
const profile = Schema.Struct({
  user: Schema.Struct({ username: Schema.String }),
  contributions: Schema.Array(
    Schema.Struct({
      date: UsageDay,
      clients: Schema.Array(
        Schema.Struct({
          client: Schema.String,
          modelId: Schema.optional(Schema.String),
          tokens: Schema.Struct(parts),
          cost: amount,
          messages: count,
          models: Schema.optional(
            Schema.Record(
              Schema.String,
              Schema.Struct({ ...parts, cost: amount, messages: count }),
            ),
          ),
        }),
      ),
    }),
  ),
});

const knownProvider = Schema.is(UsageProviderKind);

// Tokscale splits reasoning out of output. p0code includes it in output.
function accountBuckets(data: typeof profile.Type, input: TokscaleUsageInput): UsageBucket[] {
  const buckets: UsageBucket[] = [];
  for (const { date, clients } of data.contributions) {
    if (date < input.sinceDay || date > input.untilDay) continue;
    for (const client of clients) {
      const id = client.client === "copilot" ? "githubCopilot" : client.client;
      const provider = knownProvider(id) ? id : "tokscale";
      const models = Object.entries(client.models ?? {});
      if (!models.length)
        models.push([
          client.modelId || client.client,
          { ...client.tokens, cost: client.cost, messages: client.messages },
        ]);
      for (const [model, row] of models) {
        buckets.push({
          day: date,
          provider,
          model: model.trim() || client.client,
          totals: {
            uncachedInputTokens: row.input,
            cachedInputTokens: row.cacheRead,
            cacheCreationTokens: row.cacheWrite,
            outputTokens: row.output + row.reasoning,
            reasoningTokens: row.reasoning,
          },
          costUsd: row.cost,
          costSource: "providerReported",
          cacheSavingsUsd: 0,
          pricedCachedInputTokens: 0,
          records: row.messages,
          sessions: 0,
          unpricedRecords: 0,
        });
      }
    }
  }
  return buckets;
}

const fetchAccount = Effect.fn("Tokscale.readProfile")(function* (
  account: string,
  input: TokscaleUsageInput,
) {
  const url = new URL("/api/users/" + encodeURIComponent(account), origin);
  url.search = new URLSearchParams({
    period: "custom",
    from: input.sinceDay,
    to: input.untilDay,
  }).toString();
  const response = yield* HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );
  const data = yield* HttpClientResponse.schemaBodyJson(profile)(response);
  return data.user.username.toLowerCase() === account.toLowerCase()
    ? accountBuckets(data, input)
    : null;
});

// Only the public profile is read. The plugin retains its token and controls all submissions.
export const readTokscaleUsage = Effect.fn("Tokscale.readUsage")(function* (
  host: Pick<PluginHost["Service"], "invoke" | "snapshot">,
  input: TokscaleUsageInput,
  settings: {
    readonly usageModelAliases: Readonly<Record<string, string>>;
    readonly usageModelFilter?: UsageModelFilter | undefined;
  },
): Effect.fn.Return<TokscaleUsage, PluginOperationError> {
  const running = (yield* host.snapshot).plugins.some(
    (p) =>
      p.manifest.id === pluginId && p.origin === "installed" && p.enabled && p.state === "running",
  );
  if (!running)
    return yield* new PluginOperationError({
      pluginId,
      message: "Tokscale auto-publish is not running.",
    });
  const result = decodeStatus(yield* host.invoke({ pluginId, action: "status", input: {} }));
  if (Option.isNone(result))
    return yield* new PluginOperationError({ pluginId, message: "Unexpected Tokscale status." });
  const { account, config, lastRun, signedIn } = result.value;
  const status = { autoPublish: config.autoPublish, lastRun, account: signedIn ? account : null };
  if (!signedIn) return { ...status, state: "signedOut", buckets: [] };
  if (config.apiUrl !== origin || !account || !/^[a-z0-9-]{1,39}$/i.test(account))
    return { ...status, state: "unavailable", buckets: [] };
  const buckets = yield* fetchAccount(account, input).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16 * 1024 * 1024)),
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("10 seconds"),
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );
  if (!buckets) return { ...status, state: "unavailable", buckets: [] };
  const aliases = resolveModelAliases(settings.usageModelAliases);
  return {
    ...status,
    state: "ready",
    buckets: buckets
      .filter((bucket) => keepsUsageRecord(settings.usageModelFilter, bucket))
      .map((bucket) => ({ ...bucket, model: aliases.get(bucket.model) ?? bucket.model })),
  };
});
