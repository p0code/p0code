import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { gitHubApiUrls } from "./gitHubApiUrls.ts";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import {
  requireSettingsSecretLiteral,
  type ServerSettings,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess } from "./gitHubCliProcess.ts";

/**
 * Every gh run on the server shares this. A burst of them (a status poll across many checkouts)
 * otherwise starts enough at once to trip GitHub's secondary rate limit.
 */
export const GH_PROCESS_CONCURRENCY = { key: "gh", limit: 4 } as const;

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);

export const GitHubCredentialSource = Schema.Literals(["settings", "app", "env", "gh"]);
export type GitHubCredentialSource = typeof GitHubCredentialSource.Type;

export interface GitHubCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GitHubCredentialSource;
  /** The gh login the token belongs to, when gh named it. */
  readonly account?: string;
  readonly fingerprint: string;
}

const SETTINGS = "Settings → Source control & issues";

/**
 * Follows the access hint in errors an agent reads. Without it an agent that gets the work done
 * through gh in a shell says nothing, and the repository stays unreachable from p0code.
 */
export const ACCESS_HINT_STAKES =
  "Until then p0code's own features stay broken for this repository, even if gh in a shell works, so the user needs to know.";

/** A GitHub login, with the underscore enterprise-managed ones carry. Tokens are longer. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/**
 * Which credential a refused request carried and how to change it, for errors an agent or user
 * reads. Built from the source and login only, never from the token.
 */
export function credentialAccessHint(input: {
  readonly host: string;
  readonly source?: GitHubCredentialSource | undefined;
  readonly account?: string | undefined;
}): string {
  const { host, source, account } = input;
  const as = account === undefined ? "" : ` (account ${account})`;
  switch (source) {
    case "gh":
      return `p0code used ${account === undefined ? "the active gh account" : `the gh account ${account}`} for ${host}. If another account can see it, pick that account in ${SETTINGS}.`;
    case "settings":
      return `p0code used the token saved in Settings for ${host}${as}. If another account can see it, replace the token in ${SETTINGS}.`;
    case "env":
      return `p0code used the server's environment token for ${host}${as}, which outranks the account picked in ${SETTINGS}. If another account can see it, change or unset that token.`;
    case "app":
      return `p0code used its ${GitHubClient.APP_SIGN_IN.appName} sign-in for ${host}${as}, which reaches only repositories where the app is installed. Change how p0code signs in under ${SETTINGS}.`;
    case undefined:
      return `If another GitHub account can see it, pick that account in ${SETTINGS}.`;
  }
}

export class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    const variables = isGitHubDotCom(this.host) ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN and GH_HOST";
    return `No GitHub credential for ${this.host}: set ${variables}, or install the GitHub CLI and run \`gh auth login --hostname ${this.host}\`.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubNotSignedInError extends Schema.TaggedError<GitHubNotSignedInError>()(
  "GitHubNotSignedInError",
  { host: Schema.String, account: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.account === undefined
      ? `No GitHub credential for ${this.host}: run \`gh auth login --hostname ${this.host}\`.`
      : `No GitHub credential for ${this.account} on ${this.host}: run \`gh auth login --hostname ${this.host}\` for that account or pick another in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubHostDisabledError extends Schema.TaggedError<GitHubHostDisabledError>()(
  "GitHubHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `GitHub host ${this.host} is turned off in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubCliFailedError extends Schema.TaggedError<GitHubCliFailedError>()(
  "GitHubCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI could not hand over a credential for ${this.host}. Check \`gh auth status\` on the server.`;
  }
}

export class GitHubCliTimeoutError extends Schema.TaggedError<GitHubCliTimeoutError>()(
  "GitHubCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI did not hand over a credential for ${this.host} within ${this.timeoutMs / 1000} seconds. The server may be overloaded; try again.`;
  }
}

export class GitHubRepositoryAccountError extends Schema.TaggedError<GitHubRepositoryAccountError>()(
  "GitHubRepositoryAccountError",
  { host: Schema.String, repository: Schema.String, accounts: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `No GitHub account could access ${this.host}/${this.repository}. Accounts tried: ${this.accounts.join(", ")}. Check gh auth status and repository access.`;
  }
}

export type GitHubCredentialUnavailableError =
  | GitHubRepositoryAccountError
  | GitHubCliMissingError
  | GitHubNotSignedInError
  | GitHubHostDisabledError
  | GitHubCliFailedError
  | GitHubCliTimeoutError
  | SettingsSecretUnresolvedError;

export class GitHubCredentials extends Context.Service<
  GitHubCredentials,
  {
    readonly get: (
      host: string,
      repository?: string,
    ) => Effect.Effect<GitHubCredential, GitHubCredentialUnavailableError>;
    readonly accountCredential?: (
      host: string,
      repository: string,
    ) => Effect.Effect<Option.Option<GitHubCredential>, GitHubCredentialUnavailableError>;
    /** The token saved in Settings for `host`, which outranks every other source. */
    readonly saved: (
      host: string,
    ) => Effect.Effect<
      Option.Option<GitHubCredential>,
      GitHubHostDisabledError | GitHubNotSignedInError | SettingsSecretUnresolvedError
    >;
    readonly fingerprint: (host: string, token: string) => Effect.Effect<string>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubCredentials") {}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** API URLs are built from the host text, so anything but a bare hostname could redirect a token. */
export function isGitHubHost(host: string): boolean {
  return HOSTNAME.test(host);
}

function isGitHubDotCom(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

/** Restrict GH_ENTERPRISE_TOKEN to GH_HOST to prevent remote URLs from leaking it. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!isGitHubHost(host)) return null;
  const names = isGitHubDotCom(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : env.GH_HOST?.trim().toLowerCase() === host
      ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
      : [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const crypto = yield* Digest.Digest;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const quota = yield* Effect.serviceOption(GitHubQuota.GitHubQuota);
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const fingerprintOf = (host: string, token: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((digest) => `${host}:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  const fromGh = (host: string, account: string | undefined) =>
    process
      .run({
        operation: "GitHubCredentials.get",
        command: "gh",
        args: [
          "auth",
          "token",
          "--hostname",
          host,
          ...(account === undefined ? [] : ["--user", account]),
        ],
        cwd: workingDirectory,
        // Never let gh print the token into a debug log. gh answers any host but github.com with
        // the enterprise variables, which would undo the GH_HOST restriction above.
        env: {
          GH_TOKEN: "",
          GITHUB_TOKEN: "",
          GH_DEBUG: "",
          GH_PROMPT_DISABLED: "1",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
        },
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VcsProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : // gh exits non-zero with "no oauth token" when it has no login for the host.
              error._tag === "VcsProcessExitError"
              ? new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) })
              : error._tag === "VcsProcessTimeoutError"
                ? new GitHubCliTimeoutError({ host, timeoutMs: error.timeoutMs, cause: error })
                : new GitHubCliFailedError({ host, cause: error }),
        ),
        Effect.map((output) => output.stdout.trim()),
        Effect.filterOrFail(
          (token) => token !== "",
          () => new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) }),
        ),
      );

  /** The login gh uses for `host` when none is asked for, read from its config without a request. */
  const activeAccount = (host: string) =>
    process
      .run({
        operation: "GitHubCredentials.activeAccount",
        command: "gh",
        args: ["config", "get", "user", "--host", host],
        cwd: workingDirectory,
        env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        timeoutMs: 3_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) => output.stdout.trim()),
        // Only an error names it, so a gh that cannot say leaves the credential usable.
        Effect.orElseSucceed(() => ""),
      );

  const unnamed = (host: string) =>
    fromGh(host, undefined).pipe(
      Effect.map((token) => ({ token, account: undefined as string | undefined })),
    );

  /**
   * The active login, then that login's token by name, so the name in an error is the token's
   * own. Nothing that is the token or does not read as a login is kept as a name.
   */
  const fromActive = (host: string) =>
    activeAccount(host).pipe(
      Effect.flatMap((login) =>
        LOGIN.test(login)
          ? fromGh(host, login).pipe(
              Effect.map((token) => ({ token, account: login === token ? undefined : login })),
              Effect.catchTags({ GitHubNotSignedInError: () => unnamed(host) }),
            )
          : unnamed(host),
      ),
    );

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  const hostChoice = (host: string) =>
    sourceControlHost.settings.get.pipe(
      Effect.map((settings) => readSettings(settings).hosts[host]),
      Effect.orElseSucceed(() => undefined),
    );

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: readSettings(settings).tokens[host],
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  const cacheKey = (host: string, account: string | undefined) =>
    account === undefined ? host : `${host}\u0000${account}`;

  const lookup = Effect.fn("GitHubCredentials.lookup")(function* (key: string) {
    const [host = key, choice] = key.split("\u0000");
    const fromEnv = environmentToken(host, environment);
    // A chosen account that is signed out fails rather than falling back to another sign-in.
    const { token, account } =
      fromEnv !== null
        ? { token: fromEnv, account: undefined }
        : choice === undefined
          ? yield* fromActive(host)
          : { token: yield* fromGh(host, choice), account: choice as string | undefined };
    return {
      host,
      token: Redacted.make(token),
      source: fromEnv !== null ? "env" : "gh",
      ...(account === undefined ? {} : { account }),
      fingerprint: yield* fingerprintOf(host, token),
    } satisfies GitHubCredential;
  });

  const cache = yield* Cache.makeWith(lookup, {
    capacity: 32,
    // A timeout is remembered like a missing login: a gh that hangs once (e.g. on a stuck
    // keyring) hangs for the next reader too, and each retry holds a gh slot for the full timeout.
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? TOKEN_TTL
        : Exit.findErrorOption(exit).pipe(
              Option.exists((error) => error._tag === "GitHubCliFailedError"),
            )
          ? Duration.zero
          : MISSING_TTL,
  });

  const saved = Effect.fn("GitHubCredentials.saved")(function* (rawHost: string) {
    const host = normalizeHost(rawHost);
    if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
    if ((yield* hostChoice(host))?.enabled === false) {
      return yield* new GitHubHostDisabledError({ host });
    }
    const token = yield* savedToken(host);
    if (token === null) return Option.none<GitHubCredential>();
    return Option.some<GitHubCredential>({
      host,
      token: Redacted.make(token),
      source: "settings",
      fingerprint: yield* fingerprintOf(host, token),
    });
  });

  const decodeAccounts = Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        hosts: Schema.Record(
          Schema.String,
          Schema.Array(
            Schema.Struct({ login: Schema.String, active: Schema.optionalKey(Schema.Boolean) }),
          ),
        ),
      }),
    ),
  );
  const decodeAccess = Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        permissions: Schema.optionalKey(
          Schema.Struct({ push: Schema.optionalKey(Schema.Boolean) }),
        ),
      }),
    ),
  );
  const accountCache = yield* Cache.make({
    capacity: 32,
    timeToLive: TOKEN_TTL,
    lookup: (host: string) =>
      process
        .run({
          operation: "GitHubCredentials.accounts",
          command: "gh",
          args: ["auth", "status", "--hostname", host, "--json", "hosts"],
          cwd: workingDirectory,
          timeoutMs: 10_000,
          concurrency: GH_PROCESS_CONCURRENCY,
          env: {
            GH_DEBUG: "",
            GH_PROMPT_DISABLED: "1",
            GH_TOKEN: "",
            GITHUB_TOKEN: "",
            GH_ENTERPRISE_TOKEN: "",
            GITHUB_ENTERPRISE_TOKEN: "",
          },
        })
        .pipe(
          Effect.flatMap((output) => decodeAccounts(output.stdout)),
          Effect.map((status) => [
            ...new Set(
              [...(status.hosts[host] ?? [])]
                .sort((left, right) => Number(right.active === true) - Number(left.active === true))
                .map((account) => account.login),
            ),
          ]),
          Effect.orElseSucceed(() => [] as string[]),
        ),
  });
  const repositoryCache = yield* Cache.makeWith(
    Effect.fn("GitHubCredentials.repository")(function* (key: string) {
      const [host = "", repository = ""] = key.split("\0");
      const candidates = yield* Effect.forEach(
        key
          .split("\0")
          .slice(2)
          .filter((_, index) => index % 2 === 0),
        (account) => Cache.get(cache, cacheKey(host, account)),
      );
      const owner = repository.split("/")[0];
      candidates.sort(
        (left, right) =>
          Number(right.account?.toLowerCase() === owner) -
          Number(left.account?.toLowerCase() === owner),
      );
      let readable: GitHubCredential | undefined;
      for (const candidate of candidates) {
        const access = yield* http
          .execute(
            HttpClientRequest.get(`${gitHubApiUrls(host).rest}/repos/${repository}`).pipe(
              HttpClientRequest.setHeaders({
                authorization: `Bearer ${Redacted.value(candidate.token)}`,
                "user-agent": "p0code",
              }),
            ),
          )
          .pipe(
            Effect.tap((response) =>
              Option.isSome(quota)
                ? quota.value
                    .observe(host, response.headers)
                    .pipe(
                      Effect.provideService(
                        SourceControlRateLimit.CredentialScope,
                        candidate.fingerprint,
                      ),
                    )
                : Effect.void,
            ),
            Effect.flatMap((response) =>
              response.status === 200
                ? response.text.pipe(
                    Effect.flatMap(decodeAccess),
                    Effect.map((body) => ({ write: body.permissions?.push === true })),
                  )
                : Effect.succeed(null),
            ),
            Effect.scoped,
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => null),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          );
        if (access === null) continue;
        if (candidate.account?.toLowerCase() === owner || access.write) return candidate;
        readable ??= candidate;
      }
      if (readable !== undefined) return readable;
      return yield* new GitHubRepositoryAccountError({
        host,
        repository,
        accounts: candidates.map((candidate) => candidate.account ?? candidate.source),
      });
    }),
    {
      capacity: 256,
      // A failed probe can be one dropped request, so it is asked again soon.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : MISSING_TTL),
    },
  );

  /** `selected` is whether an account was picked for it, in Settings or by repository access. */
  const resolve = Effect.fn("GitHubCredentials.resolve")(function* (
    rawHost: string,
    repository?: string,
  ) {
    const host = normalizeHost(rawHost);
    const fromSettings = yield* saved(host);
    if (Option.isSome(fromSettings)) return { credential: fromSettings.value, selected: false };
    const choice = (yield* hostChoice(host))?.account;
    const fromEnv = environmentToken(host, environment) !== null;
    if (repository === undefined || choice !== undefined || fromEnv)
      return {
        credential: yield* Cache.get(cache, cacheKey(host, choice)),
        selected: choice !== undefined && !fromEnv,
      };
    const normalized = repository.toLowerCase().replace(/\.git$/, "");
    if (
      !/^[a-z0-9_-]+\/[a-z0-9_.-]+$/i.test(normalized) ||
      normalized.split("/").some((part) => part === "." || part === "..")
    )
      return yield* new GitHubNotSignedInError({ host });
    const accounts = yield* Cache.get(accountCache, host);
    if (accounts.length < 2)
      return { credential: yield* Cache.get(cache, cacheKey(host, choice)), selected: false };
    const candidates = yield* Effect.forEach(accounts, (account) =>
      Cache.get(cache, cacheKey(host, account)).pipe(Effect.option),
    );
    const available = candidates.flatMap((candidate) =>
      Option.isSome(candidate) ? [candidate.value] : [],
    );
    const key = [
      host,
      normalized,
      ...available.flatMap((candidate) => [candidate.account ?? "", candidate.fingerprint]),
    ].join("\0");
    const credential = yield* Cache.get(repositoryCache, key).pipe(
      Effect.catchTags({
        GitHubRepositoryAccountError: () =>
          Effect.fail(new GitHubRepositoryAccountError({ host, repository: normalized, accounts })),
      }),
    );
    return { credential, selected: true };
  });
  return GitHubCredentials.of({
    get: Effect.fn("GitHubCredentials.get")((host, repository) =>
      resolve(host, repository).pipe(Effect.map(({ credential }) => credential)),
    ),
    accountCredential: Effect.fn("GitHubCredentials.accountCredential")((host, repository) =>
      resolve(host, repository).pipe(
        // gh names its active login too, but only a picked account outranks the app sign-in.
        Effect.map(({ credential, selected }) =>
          selected ? Option.some(credential) : Option.none(),
        ),
        // Git waits on this for any HTTPS host, so a stalled `gh` must not hold it up.
        Effect.timeout("5 seconds"),
        Effect.catch((error) =>
          hostChoice(normalizeHost(host)).pipe(
            Effect.flatMap((choice) =>
              choice?.account === undefined
                ? Effect.succeedNone
                : Effect.fail(
                    error._tag === "TimeoutError"
                      ? new GitHubCliTimeoutError({
                          host: normalizeHost(host),
                          timeoutMs: 5_000,
                          cause: error,
                        })
                      : error,
                  ),
            ),
          ),
        ),
      ),
    ),

    saved,
    fingerprint: fingerprintOf,
    invalidate: Effect.fn("GitHubCredentials.invalidate")(function (_rawHost) {
      return Effect.all([
        Cache.invalidateAll(cache),
        Cache.invalidateAll(accountCache),
        Cache.invalidateAll(repositoryCache),
      ]).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(GitHubCredentials, make);
