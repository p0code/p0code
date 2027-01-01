import { it } from "@effect/vitest";
import { UsageDay, type PluginsSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { expect, vi } from "vite-plus/test";

import { readTokscaleUsage } from "./tokscale.ts";

const snapshot: PluginsSnapshot = {
  plugins: [
    {
      origin: "installed",
      enabled: true,
      state: "running",
      message: null,
      manifest: {
        id: "tokscale-auto-publish",
        name: "Tokscale",
        version: "0.1.2",
        description: "Usage publisher",
        unofficial: true,
        externalServices: ["tokscale.ai"],
        capabilities: [],
        httpRoutes: [],
      },
    },
  ],
};
const day = UsageDay.make("2026-08-01");
const input = { sinceDay: day, untilDay: day };
const status = {
  signedIn: true,
  account: "example",
  config: { apiUrl: "https://tokscale.ai", autoPublish: true },
  lastRun: { ok: false, at: "2026-08-01T09:00:00Z" },
};
const settings = {
  usageModelAliases: { old: "current" },
  usageModelFilter: { exclude: [{ model: "hidden" }] },
};
function host(value: unknown) {
  return { snapshot: Effect.succeed(snapshot), invoke: vi.fn(() => Effect.succeed(value)) };
}

it.effect(
  "reads only public daily models and preserves the last publish result independently",
  () =>
    Effect.gen(function* () {
      const plugin = host(status);
      const tokens = { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, reasoning: 2 };
      const row = { ...tokens, cost: 1, messages: 4 };
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json({
          user: { username: "Example" },
          contributions: [
            {
              date: day,
              clients: [
                {
                  client: "codex",
                  tokens,
                  cost: 2,
                  messages: 8,
                  models: { old: row, hidden: row },
                },
              ],
            },
          ],
        }),
      );
      const result = yield* readTokscaleUsage(plugin, input, settings).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
      );
      expect(plugin.invoke.mock.calls).toEqual([
        [{ pluginId: "tokscale-auto-publish", action: "status", input: {} }],
      ]);
      const [url, init] = upstream.mock.calls[0]!;
      expect(String(url)).toBe(
        "https://tokscale.ai/api/users/example?period=custom&from=2026-08-01&to=2026-08-01",
      );
      expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
      expect(result).toMatchObject({
        state: "ready",
        lastRun: status.lastRun,
        buckets: [
          {
            provider: "codex",
            model: "current",
            costUsd: 1,
            totals: { outputTokens: 7, reasoningTokens: 2 },
          },
        ],
      });
    }),
);

it.effect(
  "skips signed-out or custom endpoints and keeps publish status on a network failure",
  () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
      const read = (value: unknown) =>
        readTokscaleUsage(host(value), input, settings).pipe(
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
      expect(yield* read({ ...status, signedIn: false })).toMatchObject({
        state: "signedOut",
        account: null,
        buckets: [],
      });
      expect(
        yield* read({ ...status, config: { ...status.config, apiUrl: "https://example.org" } }),
      ).toMatchObject({ state: "unavailable", buckets: [] });
      expect(upstream).not.toHaveBeenCalled();
      expect(yield* read(status)).toMatchObject({
        state: "unavailable",
        buckets: [],
        lastRun: status.lastRun,
      });
      expect(upstream).toHaveBeenCalledTimes(1);
    }),
);
