import { describe, expect, it } from "@effect/vitest";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";

import { readGitHubActionRun } from "./GitHubActionRun.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

const input = { owner: "acme", repo: "web.app", runId: 42 };
const run = {
  id: 42,
  run_attempt: 3,
  name: "CI",
  status: "completed",
  conclusion: "success",
  head_sha: "a".repeat(40),
};

function harness(respond: () => Response) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const layer = GitHubRest.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(GitHubCredentials.GitHubCredentials)({
          get: (host) =>
            Effect.succeed({
              host,
              token: Redacted.make("secret-token"),
              source: "gh" as const,
              fingerprint: "test",
            }),
          saved: () => Effect.succeedNone,
          accountCredential: () => Effect.succeedNone,
          invalidate: () => Effect.void,
        }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: false,
          token: () => Effect.succeedNone,
          invalidate: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push(request);
            return Effect.succeed(HttpClientResponse.fromWeb(request, respond()));
          }),
        ),
      ),
    ),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  return { layer, requests };
}

describe("readGitHubActionRun", () => {
  it.effect("reads a run, then revalidates it with its ETag", () => {
    const answers = [
      Response.json(run, { headers: { etag: 'W/"v1"' } }),
      new Response(null, { status: 304 }),
    ];
    const { layer, requests } = harness(() => answers.shift()!);
    return Effect.gen(function* () {
      const first = yield* readGitHubActionRun(input);
      expect(first).toEqual({
        runAttempt: 3,
        status: "completed",
        conclusion: "success",
        name: "CI",
        headSha: "a".repeat(40),
        etag: 'W/"v1"',
      });
      expect(yield* readGitHubActionRun({ ...input, etag: first!.etag! })).toBeNull();
      expect(requests.map((request) => request.url)).toEqual(
        Array(2).fill("https://api.github.com/repos/acme/web.app/actions/runs/42"),
      );
      expect(requests[0]!.headers["if-none-match"]).toBeUndefined();
      expect(requests[1]!.headers["if-none-match"]).toBe('W/"v1"');
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { owner: "../user" },
    { repo: ".." },
    { repo: "web?x=1" },
    { runId: 0 },
    { runId: 1.5 },
    { etag: '"v1"\r\nx-injected: 1' },
  ])("rejects unsafe input %j before sending anything", (unsafe) => {
    const { layer, requests } = harness(() => Response.json(run));
    return Effect.gen(function* () {
      const error = yield* Effect.flip(readGitHubActionRun({ ...input, ...unsafe }));
      expect(error.reason).toBe("invalid-input");
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { reason: "invalid-response", respond: () => Response.json({ ...run, id: 43 }) },
    { reason: "invalid-response", respond: () => Response.json({ ...run, run_attempt: 0 }) },
    { reason: "invalid-response", respond: () => Response.json({ ...run, status: "queued" }) },
    {
      reason: "invalid-response",
      respond: () => Response.json({ ...run, conclusion: "success\nmore" }),
    },
    { reason: "invalid-response", respond: () => new Response("remote-text") },
    // GitHub must not be able to answer "unchanged" to a read that sent no ETag.
    { reason: "unavailable", respond: () => new Response(null, { status: 304 }) },
    { reason: "not-found", respond: () => new Response("remote-text", { status: 404 }) },
    {
      reason: "access",
      respond: () => Response.json({ message: "remote-text" }, { status: 403 }),
    },
    {
      reason: "rate-limited",
      respond: () => new Response("remote-text", { status: 429, headers: { "retry-after": "60" } }),
      retryAt: 60_000,
    },
  ])("fails as $reason without exposing the response", ({ reason, respond, retryAt }) => {
    const { layer } = harness(respond);
    return Effect.gen(function* () {
      const error = yield* Effect.flip(readGitHubActionRun(input));
      expect(error.reason).toBe(reason);
      expect(error.retryAt).toBe(retryAt);
      expect(JSON.stringify(error) + error.message).not.toMatch(/remote-text|secret-token/);
    }).pipe(Effect.provide(layer));
  });
});
