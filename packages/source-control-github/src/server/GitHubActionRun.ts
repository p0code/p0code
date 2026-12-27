import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { GitHubApiError } from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

import type {
  GitHubActionRunInput,
  GitHubActionRun,
} from "@t3tools/source-control-core/server/driver";

/** `detail` never carries response text, so it is safe to show or store. */
export class GitHubActionRunError extends Schema.TaggedError<GitHubActionRunError>()(
  "GitHubActionRunError",
  {
    reason: Schema.Literals([
      "invalid-input",
      "not-found",
      "access",
      "rate-limited",
      "unavailable",
      "invalid-response",
    ]),
    detail: Schema.String,
    /** Epoch milliseconds, when a rate limit names one. */
    retryAt: Schema.optionalKey(Schema.Finite),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const OWNER = /^[A-Za-z0-9_-]{1,100}$/;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,512}"$/;

const decodeRun = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      run_attempt: Schema.Int.check(Schema.isGreaterThan(0)),
      name: Schema.optional(Schema.NullOr(Schema.String)),
      status: Schema.String.check(Schema.isPattern(/^[a-z_]{1,40}$/)),
      conclusion: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z_]{1,40}$/))),
      head_sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    }),
  ),
);

const invalidInput = (detail: string) =>
  new GitHubActionRunError({ reason: "invalid-input", detail });

const invalidResponse = () =>
  new GitHubActionRunError({
    reason: "invalid-response",
    detail: "GitHub returned an unexpected answer for this workflow run.",
  });

function fromApiError(error: GitHubApiError): GitHubActionRunError {
  switch (error._tag) {
    case "GitHubApiNotFoundError":
      return new GitHubActionRunError({ reason: "not-found", detail: error.message });
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return new GitHubActionRunError({
        reason: "rate-limited",
        detail: error.message,
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      });
    case "GitHubApiResponseError":
      return new GitHubActionRunError({
        reason: error.status === 403 ? "access" : "unavailable",
        detail: `GitHub returned HTTP ${error.status}.`,
      });
    case "GitHubApiRequestError":
    case "GitHubAppSessionError":
    case "GitHubCliFailedError":
    case "GitHubCliTimeoutError":
      return new GitHubActionRunError({ reason: "unavailable", detail: error.message });
    default:
      return new GitHubActionRunError({ reason: "access", detail: error.message });
  }
}

/** Reads one github.com workflow run; null only when `etag` still matches. */
export const readGitHubActionRun = Effect.fn("readGitHubActionRun")(function* (
  input: GitHubActionRunInput,
): Effect.fn.Return<GitHubActionRun | null, GitHubActionRunError, GitHubRest.GitHubRest> {
  const { owner, repo, runId, etag } = input;
  if (!OWNER.test(owner) || !REPO.test(repo)) {
    return yield* invalidInput("The GitHub repository name is not valid.");
  }
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    return yield* invalidInput("The workflow run ID is not valid.");
  }
  if (etag !== undefined && !ETAG.test(etag)) {
    return yield* invalidInput("The saved workflow run ETag is not valid.");
  }

  const api = yield* GitHubRest.GitHubRest;
  const response = yield* api
    .rest({
      host: "github.com",
      operation: "readActionRun",
      path: `repos/${owner}/${repo}/actions/runs/${runId}`,
      ...(etag === undefined ? {} : { ifNoneMatch: etag }),
    })
    .pipe(Effect.mapError(fromApiError));
  if (response.status === 304 && etag !== undefined) return null;
  if (response.status !== 200 || response.truncated) return yield* invalidResponse();

  const run = yield* decodeRun(response.body).pipe(Effect.mapError(invalidResponse));
  if (run.id !== runId || (run.status === "completed") !== (run.conclusion !== null))
    return yield* invalidResponse();
  const nextEtag = response.headers.etag;
  return {
    runAttempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
    name: run.name || `Run ${runId}`,
    headSha: run.head_sha,
    ...(nextEtag !== undefined && ETAG.test(nextEtag) ? { etag: nextEtag } : {}),
  };
});
