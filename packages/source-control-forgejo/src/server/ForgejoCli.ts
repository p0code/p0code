import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";
import * as Redacted from "effect/Redacted";
import * as Base64 from "effect/encoding/Base64";
import * as Yaml from "yaml";
// @effect-diagnostics-next-line nodeBuiltinImport:off - fj storage paths use explicit Windows and POSIX layouts, independently of this process's platform.
import * as NodePath from "node:path";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { SourceControlProviderContext } from "@t3tools/source-control-core/server/SourceControlProvider";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import { chosenForgejoLogin, settings as forgejoSettings } from "../shared/definition.ts";

// A Gitea list page can hold 50 pull request bodies; tea's output is otherwise capped at 1 MB.
const API_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const encodeApiBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export class ForgejoCliError extends Schema.TaggedError<ForgejoCliError>()("ForgejoCliError", {
  command: Schema.Literals(["fj", "tea"]),
  cwd: Schema.String,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.optional(
    Schema.Literals([
      "missing-cli",
      "authentication",
      "forbidden",
      "not-found",
      "rate-limit",
      "invalid-response",
    ]),
  ),
  httpStatus: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const ForgejoLoginSchema = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  ssh_host: Schema.optional(Schema.String),
  valid: Schema.optional(Schema.String),
  user: Schema.String,
  default: Schema.String,
});

export function parseForgejoLogins(raw: string) {
  const decoded = decodeJsonResult(Schema.Array(ForgejoLoginSchema))(raw);
  return Result.isSuccess(decoded) ? decoded.success : [];
}

export const ForgejoKeysSchema = Schema.Struct({
  hosts: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literals(["Application", "OAuth"]),
      token: Schema.String,
    }),
  ),
  aliases: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const parseForgejoKeys = decodeJsonResult(ForgejoKeysSchema);

function forgejoKeysPaths(input: {
  readonly platform: string;
  readonly home: string;
  readonly dataHome?: string;
  readonly appData?: string;
}) {
  if (input.platform === "darwin")
    return ["forgejo-cli", "Cyborus"].map((organization) =>
      NodePath.join(
        input.home,
        "Library",
        "Application Support",
        `${organization}.forgejo-cli`,
        "keys.json",
      ),
    );
  if (input.platform === "win32")
    return ["forgejo-cli", "Cyborus"].map((organization) =>
      NodePath.win32.join(
        input.appData || NodePath.win32.join(input.home, "AppData", "Roaming"),
        organization,
        "forgejo-cli",
        "data",
        "keys.json",
      ),
    );
  return [
    NodePath.join(
      input.dataHome && NodePath.isAbsolute(input.dataHome)
        ? input.dataHome
        : NodePath.join(input.home, ".local", "share"),
      "forgejo-cli",
      "keys.json",
    ),
  ];
}

const TeaConfigSchema = Schema.Struct({
  logins: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          url: Schema.String,
          token: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
});

/** tea keeps its logins where `adrg/xdg` puts config files, or in its legacy `~/.tea`. */
function teaConfigPaths(input: {
  readonly platform: string;
  readonly home: string;
  readonly configHome?: string;
  readonly localAppData?: string;
}) {
  const configHome =
    input.configHome && NodePath.isAbsolute(input.configHome)
      ? input.configHome
      : input.platform === "darwin"
        ? NodePath.join(input.home, "Library", "Application Support")
        : input.platform === "win32"
          ? input.localAppData || NodePath.win32.join(input.home, "AppData", "Local")
          : NodePath.join(input.home, ".config");
  const join = input.platform === "win32" ? NodePath.win32.join : NodePath.join;
  return [join(configHome, "tea", "config.yml"), join(input.home, ".tea", "tea.yml")];
}

export interface ForgejoRepositoryInput {
  readonly cwd: string;
  readonly context?: SourceControlProviderContext;
  readonly repository?: string;
  readonly reference?: string;
  readonly host?: string;
}

export interface ForgejoRepository {
  readonly command?: "fj" | "tea";
  readonly login: string;
  readonly repository: string;
  readonly baseUrl: string;
  /** Chosen among several logins on the server, or named in Settings. */
  readonly picked?: boolean;
}

export interface ForgejoApiInput extends ForgejoRepositoryInput {
  readonly path: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly body?: unknown;
}

export class ForgejoCli extends Context.Service<
  ForgejoCli,
  {
    readonly execute: (input: {
      readonly command?: "fj" | "tea";
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, ForgejoCliError>;
    readonly listLogins?: (input: {
      readonly cwd: string;
      readonly command: "fj" | "tea";
      readonly remoteUrl?: string;
    }) => Effect.Effect<ReturnType<typeof parseForgejoLogins>, ForgejoCliError>;
    readonly getAccount?: (input: {
      readonly cwd: string;
      readonly baseUrl: string;
    }) => Effect.Effect<string, ForgejoCliError>;
    readonly resolveRepository: (
      input: ForgejoRepositoryInput,
    ) => Effect.Effect<ForgejoRepository, ForgejoCliError>;
    readonly api: (
      input: ForgejoApiInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, ForgejoCliError>;
    /**
     * The `Authorization` header for Git over HTTPS to `url`, only when a particular login had
     * to be chosen for it; otherwise Git keeps its own credentials.
     */
    readonly gitAuthorization?: (
      url: URL,
    ) => Effect.Effect<Redacted.Redacted<string> | undefined, ForgejoCliError>;
  }
>()("@t3tools/source-control-forgejo/server/ForgejoCli") {}

export function parseForgejoRemote(value: string) {
  if (/^(?:https?|ssh):\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return {
        host: url.host.toLowerCase(),
        hostname: url.hostname.toLowerCase(),
        ssh: url.protocol === "ssh:",
        path: url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, ""),
      };
    } catch {
      return null;
    }
  }
  // SCP remotes may omit the username; URL treats these as a custom scheme.
  const ssh = /^(?:[^@/]+@)?([^:/]+):([^/].*)$/.exec(value);
  return ssh?.[1] && ssh[2]
    ? {
        host: ssh[1].toLowerCase(),
        hostname: ssh[1].toLowerCase(),
        ssh: true,
        path: ssh[2].replace(/\.git$/, ""),
      }
    : null;
}

/** Every login that can serve the remote; a root login loses to one mounted deeper on its host. */
function matchingForgejoLogins(
  logins: ReturnType<typeof parseForgejoLogins>,
  remote: NonNullable<ReturnType<typeof parseForgejoRemote>>,
  requestedHost?: string,
  hostOnly = false,
) {
  let matches = [
    ...new Map(
      logins
        .filter((login) => {
          const url = parseForgejoRemote(login.url);
          if (!url) return false;
          if (requestedHost !== undefined && url.host !== requestedHost.toLowerCase()) return false;
          return remote.ssh
            ? login.ssh_host?.toLowerCase() === remote.host ||
                login.ssh_host?.toLowerCase() === remote.hostname ||
                url.hostname === remote.hostname
            : url.host === remote.host &&
                ((hostOnly && !remote.path) ||
                  !url.path ||
                  remote.path === url.path ||
                  remote.path.startsWith(`${url.path}/`));
        })
        .map((login) => [login.name, login]),
    ).values(),
  ];
  if (!remote.ssh && remote.path) {
    const depth = (login: (typeof matches)[number]) =>
      parseForgejoRemote(login.url)?.path.length ?? 0;
    const deepest = Math.max(...matches.map(depth));
    matches = matches.filter((login) => depth(login) === deepest);
  }
  return matches;
}

/** A server's logins as one URL, whatever trailing slash or letter case they were saved with. */
const forgejoServerUrl = (url: string) => url.replace(/\/+$/, "").toLowerCase();

/**
 * The login serving the remote's server, or none when several servers match. Of several accounts
 * on one server this is the default; `resolveRepository` chooses among them per repository.
 */
export function matchForgejoLogin(
  logins: ReturnType<typeof parseForgejoLogins>,
  remote: NonNullable<ReturnType<typeof parseForgejoRemote>>,
  requestedHost?: string,
  hostOnly = false,
) {
  const matches = matchingForgejoLogins(logins, remote, requestedHost, hostOnly);
  return new Set(matches.map((login) => forgejoServerUrl(login.url))).size === 1
    ? (matches.find((login) => login.default === "true") ?? matches[0])
    : undefined;
}

type Candidate = {
  readonly command: "fj" | "tea";
  readonly login: typeof ForgejoLoginSchema.Type;
};

const RepositoryAccess = Schema.Struct({
  permissions: Schema.optional(
    Schema.Struct({
      push: Schema.optional(Schema.Boolean),
      admin: Schema.optional(Schema.Boolean),
    }),
  ),
});

const ForgejoKeysConfig = Config.all({
  dataHome: Config.String("XDG_DATA_HOME").pipe(Config.option),
  appData: Config.String("APPDATA").pipe(Config.option),
  configHome: Config.String("XDG_CONFIG_HOME").pipe(Config.option),
  localAppData: Config.String("LOCALAPPDATA").pipe(Config.option),
});

/** How long a repository keeps the login chosen for it among several. */
const CHOICE_TTL_MS = 5 * 60_000;

export const make = Effect.gen(function* () {
  // Optional strings cannot fail to decode.
  const { dataHome, appData, configHome, localAppData } = yield* Effect.suspend(
    () => ForgejoKeysConfig,
  ).pipe(Effect.orDie);
  const { process, settings: hostSettings } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const authLock = yield* Semaphore.make(1);
  const authenticated = new Map<string, { token: string; time: number }>();
  const choices = new Map<string, { name: string; time: number }>();
  const forgejoLoginsSetting = hostSettings.get.pipe(
    Effect.map(
      (current) =>
        readSourceControlHostSettings(forgejoSettings, current.sourceControlHosts.forgejo).logins,
    ),
    Effect.orElseSucceed(() => ""),
  );
  const execute: ForgejoCli["Service"]["execute"] = (input) =>
    process
      .run({
        ...input,
        operation: "ForgejoCli.execute",
        command: input.command ?? "tea",
        timeoutMs: input.timeoutMs ?? 30_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ForgejoCliError({
              command: input.command ?? "tea",
              cwd: input.cwd,
              ...(input.command === "fj" ? {} : { cause }),
              ...(cause._tag === "VcsProcessSpawnError"
                ? { reason: "missing-cli" as const }
                : cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                  ? { reason: "authentication" as const }
                  : {}),
              detail:
                cause._tag === "VcsProcessSpawnError"
                  ? "Install Forgejo CLI (`fj` 0.6 or later) or Gitea CLI (`tea` 0.16 or later) and retry."
                  : cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication"
                    ? "Authenticate this server with `fj auth login`, `fj auth add-token`, or `tea login add`."
                    : "Forgejo CLI command failed.",
            }),
        ),
      );

  const readKeys = Effect.fn("ForgejoCli.readKeys")(function* (cwd: string) {
    for (const path of forgejoKeysPaths({
      platform: yield* HostProcess.Platform,
      home: yield* HostProcess.HomeDirectory,
      ...(Option.isSome(dataHome) ? { dataHome: dataHome.value } : {}),
      ...(Option.isSome(appData) ? { appData: appData.value } : {}),
    })) {
      const exists = yield* fileSystem.exists(path).pipe(
        Effect.mapError(
          () =>
            new ForgejoCliError({
              command: "fj",
              cwd,
              reason: "authentication",
              detail: "Could not read fj authentication storage.",
            }),
        ),
      );
      if (!exists) continue;
      const raw = yield* fileSystem.readFileString(path).pipe(
        Effect.mapError(
          () =>
            new ForgejoCliError({
              command: "fj",
              cwd,
              reason: "authentication",
              detail: "Could not read fj authentication storage.",
            }),
        ),
      );
      const decoded = parseForgejoKeys(raw);
      if (Result.isFailure(decoded))
        return yield* new ForgejoCliError({
          command: "fj",
          cwd,
          reason: "authentication",
          detail: "fj authentication storage is invalid. Authenticate again with fj.",
        });
      return decoded.success;
    }
    const empty: typeof ForgejoKeysSchema.Type = { hosts: {}, aliases: {} };
    return empty;
  });

  const publicLogins = (
    keys: typeof ForgejoKeysSchema.Type,
    remoteUrl?: string,
  ): ReturnType<typeof parseForgejoLogins> => {
    const remote = remoteUrl ? parseForgejoRemote(remoteUrl) : null;
    return Object.keys(keys.hosts).flatMap((host) => {
      const url = parseForgejoRemote(`https://${host}`);
      // fj drops URL mounts during whoami and OAuth renewal; tea supports them.
      if (!url || url.path) return [];
      // fj omits the scheme in storage. Only an explicit matching HTTP remote opts into HTTP.
      const scheme =
        remote && !remote.ssh && remote.host === url.host && /^http:\/\//i.test(remoteUrl ?? "")
          ? "http"
          : "https";
      const login = { name: host, url: `${scheme}://${host}`, user: "", default: "false" };
      const aliases = Object.entries(keys.aliases ?? {})
        .filter(([, target]) => target === host)
        .map(([alias]) => ({ ...login, ssh_host: alias }));
      return aliases.length ? aliases : [login];
    });
  };

  const listLogins: NonNullable<ForgejoCli["Service"]["listLogins"]> = Effect.fn(
    "ForgejoCli.listLogins",
  )(function* (input) {
    if (input.command === "fj") {
      const keys = yield* readKeys(input.cwd).pipe(Effect.result);
      if (Result.isFailure(keys)) {
        // Stale credentials from an uninstalled fj must not disable an available tea login.
        const available = yield* execute({ command: "fj", cwd: input.cwd, args: ["version"] }).pipe(
          Effect.result,
        );
        if (Result.isFailure(available) && available.failure.reason === "missing-cli") return [];
        return yield* keys.failure;
      }
      return publicLogins(keys.success, input.remoteUrl);
    }
    return parseForgejoLogins(
      (yield* execute({ cwd: input.cwd, args: ["login", "list", "--output", "json"] })).stdout,
    );
  });

  const requestFj = Effect.fn("ForgejoCli.requestFj")(
    function* (input: {
      readonly cwd: string;
      readonly baseUrl: string;
      readonly token: string;
      readonly path: string;
      readonly method?: ForgejoApiInput["method"];
      readonly body?: string;
    }) {
      const base = new URL(`${input.baseUrl}/api/v1/`);
      const apiUrl = (path: string, from: string) => {
        const url = URL.parse(path, from);
        return url &&
          url.origin === base.origin &&
          url.pathname.startsWith(base.pathname) &&
          !url.username &&
          !url.password
          ? url
          : undefined;
      };
      const requested = apiUrl(input.path, base.href);
      if (!requested)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          detail: "Invalid Forgejo API path.",
        });
      let url = requested;
      const send = (target: URL) => {
        let request = HttpClientRequest.make(input.method ?? "GET")(target.toString()).pipe(
          HttpClientRequest.setHeader("Authorization", `token ${input.token}`),
        );
        if (input.body !== undefined)
          request = request.pipe(HttpClientRequest.bodyText(input.body, "application/json"));
        return httpClient
          .execute(request)
          .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      };
      let response = yield* send(url);
      // Forgejo redirects a renamed repository's API paths before running the handler,
      // so the same method and body are re-sent. The token never leaves the API base.
      for (let hops = 0; hops < 5; hops++) {
        const location = response.headers.location;
        const next =
          location && [301, 302, 307, 308].includes(response.status)
            ? apiUrl(location, url.href)
            : undefined;
        if (!next) break;
        url = next;
        response = yield* send(url);
      }
      const status = response.status;
      const body =
        status === 204 || status === 205
          ? { text: "", truncated: false, invalidUtf8: false }
          : yield* collectUint8StreamText({
              stream: response.stream,
              maxBytes: 8 * 1024 * 1024,
            });
      if (body.truncated || body.invalidUtf8)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          reason: "invalid-response",
          detail: "Forgejo returned an oversized or invalid response.",
        });
      if (status < 200 || status >= 300) {
        const detail =
          status === 404
            ? "Forgejo repository or pull request was not found."
            : body.text
              ? `Forgejo API request failed (HTTP ${status}): ${body.text}`
              : `Forgejo API request failed (HTTP ${status}). Check this server's fj credentials and permissions.`;
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          httpStatus: status,
          ...(status === 401
            ? { reason: "authentication" as const }
            : status === 403
              ? { reason: "forbidden" as const }
              : status === 404
                ? { reason: "not-found" as const }
                : status === 429
                  ? { reason: "rate-limit" as const }
                  : {}),
          detail,
        });
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: body.text,
        stderr: `HTTP/1.1 ${status}\n${response.headers.link ? `link: ${response.headers.link}\n` : ""}`,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.timeout(30_000),
        Effect.mapError((error) =>
          error._tag === "ForgejoCliError"
            ? error
            : new ForgejoCliError({
                command: "fj",
                cwd: input.cwd,
                detail: "Forgejo API request failed or timed out.",
              }),
        ),
      ),
  );

  const authenticateFj = Effect.fn("ForgejoCli.authenticateFj")(function* (
    cwd: string,
    login: typeof ForgejoLoginSchema.Type,
  ) {
    const keys = yield* readKeys(cwd);
    const token = keys.hosts[login.name]?.token;
    const now = yield* Clock.currentTimeMillis;
    const cached = authenticated.get(login.url);
    if (token && cached?.token === token && now - cached.time < 30_000) return token;
    // fj reads the cwd repository even with --host and fails on an unborn branch.
    yield* execute({
      command: "fj",
      cwd: yield* HostProcess.HomeDirectory,
      args: ["--host", login.url, "whoami"],
    });
    // fj owns OAuth renewal. Re-read the file after it has refreshed an expired token.
    const refreshed = (yield* readKeys(cwd)).hosts[login.name]?.token;
    if (!refreshed)
      return yield* new ForgejoCliError({
        command: "fj",
        cwd,
        reason: "authentication",
        detail: "fj has no credentials for this server. Authenticate again with fj.",
      });
    authenticated.set(login.url, { token: refreshed, time: now });
    return refreshed;
  }, authLock.withPermits(1));

  const getAccount: NonNullable<ForgejoCli["Service"]["getAccount"]> = Effect.fn(
    "ForgejoCli.getAccount",
  )(function* (input) {
    const logins = yield* listLogins({ cwd: input.cwd, command: "fj", remoteUrl: input.baseUrl });
    const login = logins.find(
      (item) => item.url.replace(/\/+$/, "") === input.baseUrl.replace(/\/+$/, ""),
    );
    if (!login)
      return yield* new ForgejoCliError({
        command: "fj",
        cwd: input.cwd,
        reason: "authentication",
        detail: "fj has no credentials for this server.",
      });
    const token = yield* authenticateFj(input.cwd, login);
    const currentUser = yield* requestFj({
      cwd: input.cwd,
      baseUrl: login.url.replace(/\/+$/, ""),
      token,
      path: "user",
    });
    const user = decodeJsonResult(Schema.Struct({ login: Schema.String }))(currentUser.stdout);
    if (Result.isFailure(user) || !user.success.login.trim())
      return yield* new ForgejoCliError({
        command: "fj",
        cwd: input.cwd,
        reason: "invalid-response",
        detail: "Forgejo returned an invalid account response.",
      });
    return user.success.login;
  });

  const resolveTarget = Effect.fn("ForgejoCli.resolveTarget")(function* (
    input: ForgejoRepositoryInput,
    hostOnly = false,
  ) {
    const referenceRemote = input.reference ? parseForgejoRemote(input.reference) : null;
    let remoteUrl = [input.reference, input.repository, input.context?.remoteUrl].find(
      (value) => value && parseForgejoRemote(value),
    );
    let remote =
      referenceRemote ??
      (input.repository ? parseForgejoRemote(input.repository) : null) ??
      (input.context ? parseForgejoRemote(input.context.remoteUrl) : null);
    if (!remote && (!input.repository || input.host)) {
      const result = yield* process
        .run({
          operation: "ForgejoCli.remote",
          command: "git",
          args: input.host ? ["remote", "-v"] : ["remote", "get-url", "origin"],
          cwd: input.cwd,
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ForgejoCliError({
                command: "tea",
                cwd: input.cwd,
                detail: "Could not resolve the Forgejo repository remote.",
                cause,
              }),
          ),
        );
      if (input.host) {
        const matchingUrls = [
          ...new Set(
            result.stdout.split("\n").flatMap((line) => {
              // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
              const url = /^\S+\s+(https?:\/\/\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/.exec(
                line.trim(),
              )?.[1];
              return url && parseForgejoRemote(url)?.host === input.host?.toLowerCase()
                ? [url]
                : [];
            }),
          ),
        ];
        const origins = [...new Set(matchingUrls.map((url) => new URL(url).origin))];
        remoteUrl =
          matchingUrls.length === 1
            ? matchingUrls[0]
            : origins.length === 1
              ? origins[0]
              : undefined;
      } else {
        remoteUrl = result.stdout.trim();
      }
      remote = remoteUrl ? parseForgejoRemote(remoteUrl) : null;
    }
    if (
      input.host &&
      !remote?.ssh &&
      remote?.host !== input.host.toLowerCase() &&
      remote?.hostname !== input.host.toLowerCase()
    )
      remote = {
        host: input.host.toLowerCase(),
        hostname: input.host.split(":")[0] ?? input.host,
        ssh: false,
        path: remote?.path ?? "",
      };
    // A reference or repository URL names the host; the project's own remote decides the scheme.
    const callerNamedRemote =
      referenceRemote ?? (input.repository ? parseForgejoRemote(input.repository) : null);
    const schemeSource = callerNamedRemote ? input.context?.remoteUrl : remoteUrl;
    const schemeRemoteUrl =
      schemeSource && parseForgejoRemote(schemeSource)?.ssh
        ? input.context?.provider.baseUrl
        : schemeSource;
    const fjLogins = yield* listLogins({
      cwd: input.cwd,
      command: "fj",
      ...(schemeRemoteUrl ? { remoteUrl: schemeRemoteUrl } : {}),
    });
    const requestedHost = input.host ?? input.context?.requestedHost;
    const matchHostOnly = hostOnly || (!!input.host && !remote?.path);
    const selectLogin = (logins: ReturnType<typeof parseForgejoLogins>) =>
      remote
        ? matchForgejoLogin(logins, remote, remote.ssh ? requestedHost : undefined, matchHostOnly)
        : (logins.find((item) => item.default === "true") ??
          (new Set(logins.map((item) => item.name)).size === 1 ? logins[0] : undefined));
    let login = selectLogin(fjLogins);
    if (
      !login &&
      fjLogins.some(
        (item) =>
          !remote ||
          matchForgejoLogin([item], remote, remote.ssh ? requestedHost : undefined, matchHostOnly),
      )
    ) {
      const available = yield* execute({ command: "fj", cwd: input.cwd, args: ["version"] }).pipe(
        Effect.result,
      );
      if (Result.isSuccess(available))
        return yield* new ForgejoCliError({
          command: "fj",
          cwd: input.cwd,
          reason: "authentication",
          detail: "Multiple fj logins match this repository. Specify its full server URL.",
        });
      if (available.failure.reason !== "missing-cli") return yield* available.failure;
    }
    if (login) {
      const auth = yield* authenticateFj(input.cwd, login).pipe(Effect.result);
      if (Result.isFailure(auth)) {
        if (auth.failure.reason === "missing-cli") login = undefined;
        else return yield* auth.failure;
      }
    }
    // fj keeps one login per server; several accounts on a server are tea logins.
    const teaLogins = login ? [] : yield* listLogins({ cwd: input.cwd, command: "tea" });
    const server = login ?? selectLogin(teaLogins);
    if (!server)
      return yield* new ForgejoCliError({
        command: "tea",
        cwd: input.cwd,
        reason: "authentication",
        detail:
          "No matching Forgejo login. Use `fj auth login`, `fj auth add-token`, or `tea login add` for this server. For a server under a URL subpath, use `tea login add`. Use full server URLs when several servers match.",
      });
    const candidates: ReadonlyArray<Candidate> = login
      ? [{ command: "fj", login }]
      : (remote
          ? matchingForgejoLogins(
              teaLogins,
              remote,
              remote.ssh ? requestedHost : undefined,
              matchHostOnly,
            )
          : [server]
        )
          .filter((item) => forgejoServerUrl(item.url) === forgejoServerUrl(server.url))
          .sort((left, right) => Number(right.default === "true") - Number(left.default === "true"))
          .map((item) => ({ command: "tea", login: item }));
    const baseUrl = server.url.replace(/\/+$/, "");
    const path =
      referenceRemote?.path ??
      (input.repository && !parseForgejoRemote(input.repository)
        ? input.repository
        : remote?.path) ??
      "";
    const basePath = new URL(server.url).pathname.replace(/^\/+|\/+$/g, "");
    const relativePath =
      basePath && path.split("/").length > 2 && path.startsWith(`${basePath}/`)
        ? path.slice(basePath.length + 1)
        : path;
    const repositoryPath = relativePath.replace(/\/pulls\/\d+.*$/, "").replace(/\.git$/, "");
    const named = /^[^/\s]+\/[^/\s]+$/.test(repositoryPath) ? repositoryPath : undefined;
    const chosen = yield* chooseLogin(input.cwd, candidates, baseUrl, named);
    const picked = chosen.picked;
    let { command, login: selected } = chosen.candidate;
    if (hostOnly)
      return {
        command,
        login: selected.name,
        repository: "",
        baseUrl,
        ...(picked ? { picked } : {}),
      };
    if (command === "fj" && !repositoryPath.includes("/")) {
      selected = {
        ...selected,
        user: yield* getAccount({ cwd: input.cwd, baseUrl: selected.url }),
      };
    }
    const repository = repositoryPath.includes("/")
      ? repositoryPath
      : `${selected.user}/${repositoryPath}`;
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository))
      return yield* new ForgejoCliError({
        command,
        cwd: input.cwd,
        detail: "Specify a Forgejo repository as owner/repository or its full server URL.",
      });
    return {
      command,
      login: selected.name,
      repository,
      baseUrl,
      ...(picked ? { picked } : {}),
    } satisfies ForgejoRepository;
  });

  /** Fills in fj's account, which its storage does not record. */
  const withAccount = (cwd: string, candidate: Candidate) =>
    candidate.command === "fj" && !candidate.login.user
      ? getAccount({ cwd, baseUrl: candidate.login.url }).pipe(
          Effect.map((user) => ({ ...candidate, login: { ...candidate.login, user } })),
          Effect.orElseSucceed(() => candidate),
        )
      : Effect.succeed(candidate);

  /**
   * One login for a repository: the one Settings names, else the only one, else the owner's,
   * else one that can write, then one that can read. A choice among several is cached briefly.
   */
  const chooseLogin = Effect.fn("ForgejoCli.chooseLogin")(function* (
    cwd: string,
    candidates: ReadonlyArray<Candidate>,
    baseUrl: string,
    repository: string | undefined,
  ) {
    const first = candidates[0];
    if (!first)
      return yield* new ForgejoCliError({
        command: "tea",
        cwd,
        reason: "authentication",
        detail: "No matching Forgejo login.",
      });
    const pin = chosenForgejoLogin(
      yield* forgejoLoginsSetting,
      repository ? `${baseUrl}/${repository}` : baseUrl,
    );
    if (pin) {
      const named = (candidate: Candidate) =>
        candidate.login.name === pin.login ||
        candidate.login.user.toLowerCase() === pin.login.toLowerCase();
      const found =
        candidates.find(named) ??
        (yield* Effect.forEach(candidates, (candidate) => withAccount(cwd, candidate))).find(named);
      if (found) return { candidate: found, picked: true };
      // A chosen account must never be swapped for another one silently.
      return yield* new ForgejoCliError({
        command: "tea",
        cwd,
        reason: "authentication",
        detail: `The Forgejo login "${pin.login}" chosen in Settings for ${pin.prefix} is not signed in on ${baseUrl}. Sign it in with tea or fj, or change the setting.`,
      });
    }
    if (candidates.length === 1 || !repository) return { candidate: first, picked: false };
    const key = [
      forgejoServerUrl(baseUrl),
      repository.toLowerCase(),
      ...candidates.map((candidate) => `${candidate.command}:${candidate.login.name}`),
    ].join("\0");
    const now = yield* Clock.currentTimeMillis;
    const cached = choices.get(key);
    const remembered =
      cached && now - cached.time < CHOICE_TTL_MS
        ? candidates.find((candidate) => candidate.login.name === cached.name)
        : undefined;
    if (remembered) return { candidate: remembered, picked: true };
    const remember = (candidate: Candidate) => {
      choices.set(key, { name: candidate.login.name, time: now });
      return { candidate, picked: true };
    };
    const accounts = yield* Effect.forEach(candidates, (candidate) => withAccount(cwd, candidate));
    const owner = repository.split("/")[0]?.toLowerCase();
    const ownerAccount = accounts.find((candidate) => candidate.login.user.toLowerCase() === owner);
    if (ownerAccount) return remember(ownerAccount);
    let readable: Candidate | undefined;
    for (const candidate of accounts) {
      const access = yield* send(
        cwd,
        {
          command: candidate.command,
          login: candidate.login.name,
          repository,
          baseUrl,
        },
        `repos/${repository.split("/").map(encodeURIComponent).join("/")}`,
      ).pipe(
        Effect.map((output) => decodeJsonResult(RepositoryAccess)(output.stdout)),
        Effect.map((decoded) =>
          Result.isSuccess(decoded)
            ? decoded.success.permissions?.push === true ||
              decoded.success.permissions?.admin === true
            : false,
        ),
        Effect.option,
      );
      if (Option.isNone(access)) continue;
      if (access.value) return remember(candidate);
      readable ??= candidate;
    }
    if (readable) return remember(readable);
    // No login sees it, as for a repository about to be created: the server's default login
    // gets the request and its error.
    return { candidate: first, picked: true };
  });

  const resolveRepository = (input: ForgejoRepositoryInput) => resolveTarget(input);

  const send = Effect.fn("ForgejoCli.send")(function* (
    cwd: string,
    repository: ForgejoRepository,
    path: string,
    method?: ForgejoApiInput["method"],
    stdin?: string,
  ) {
    if (repository.command === "fj") {
      const token = (yield* readKeys(cwd)).hosts[repository.login]?.token;
      if (!token)
        return yield* new ForgejoCliError({
          command: "fj",
          cwd,
          reason: "authentication",
          detail: "fj has no credentials for this server.",
        });
      return yield* requestFj({
        cwd,
        baseUrl: repository.baseUrl,
        token,
        path,
        ...(method === undefined ? {} : { method }),
        ...(stdin === undefined ? {} : { body: stdin }),
      });
    }
    const result = yield* execute({
      cwd,
      args: [
        "api",
        "--include",
        "--login",
        repository.login,
        ...(repository.repository ? ["--repo", repository.repository] : []),
        "--method",
        method ?? "GET",
        ...(stdin === undefined ? [] : ["--data", "@-"]),
        `${repository.baseUrl}/api/v1/${path}`,
      ],
      ...(stdin === undefined ? {} : { stdin }),
      maxOutputBytes: API_MAX_OUTPUT_BYTES,
    });
    // tea reports HTTP failures with exit code zero; use its response status.
    const status = Number(/^HTTP\/\S+ (\d{3})/m.exec(result.stderr)?.[1]);
    if (!status || status >= 400) {
      const body = result.stdout.trim();
      return yield* new ForgejoCliError({
        command: "tea",
        cwd,
        ...(status ? { httpStatus: status } : {}),
        ...(status === 401
          ? { reason: "authentication" as const }
          : status === 403
            ? { reason: "forbidden" as const }
            : status === 404
              ? { reason: "not-found" as const }
              : status === 429
                ? { reason: "rate-limit" as const }
                : {}),
        detail:
          status === 401 || status === 403
            ? "Forgejo denied access. Check this server's `tea login` credentials and permissions."
            : status === 404
              ? "Forgejo repository or pull request was not found."
              : status === 429
                ? "Forgejo API rate limit exceeded."
                : !status
                  ? "Forgejo API request failed without an HTTP status."
                  : body
                    ? `Forgejo API request failed (HTTP ${status}): ${body}`
                    : `Forgejo API request failed (HTTP ${status}).`,
      });
    }
    if (result.stdoutTruncated)
      return yield* new ForgejoCliError({
        command: "tea",
        cwd,
        reason: "invalid-response",
        detail: "Forgejo API response exceeded the output size limit.",
      });
    return result;
  });

  const api = Effect.fn("ForgejoCli.api")(function* (input: ForgejoApiInput) {
    const repository = yield* resolveTarget(
      input,
      input.path.replace(/^\/+/, "") === "user" && (!input.method || input.method === "GET"),
    );
    const stdin =
      input.body === undefined
        ? undefined
        : yield* encodeApiBody(input.body).pipe(
            Effect.mapError(
              (cause) =>
                new ForgejoCliError({
                  command: "tea",
                  cwd: input.cwd,
                  detail: "Could not encode the Forgejo request body.",
                  cause,
                }),
            ),
          );
    let path = input.path.replace(/^\/+/, "");
    if (input.repository && input.repository !== repository.repository) {
      // Repository identities retain the server mount path; API routes do not.
      const prefix = `repos/${input.repository.split("/").map(encodeURIComponent).join("/")}`;
      if (path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`)) {
        path = `repos/${repository.repository.split("/").map(encodeURIComponent).join("/")}${path.slice(prefix.length)}`;
      }
    }
    return yield* send(input.cwd, repository, path, input.method, stdin);
  });

  /** The token tea saved for `login` on `baseUrl`; another server's login never qualifies. */
  const readTeaToken = Effect.fn("ForgejoCli.readTeaToken")(function* (
    cwd: string,
    login: string,
    baseUrl: string,
  ) {
    const fail = new ForgejoCliError({
      command: "tea",
      cwd,
      reason: "authentication",
      detail: "Could not read the tea login's token.",
    });
    for (const path of teaConfigPaths({
      platform: yield* HostProcess.Platform,
      home: yield* HostProcess.HomeDirectory,
      ...(Option.isSome(configHome) ? { configHome: configHome.value } : {}),
      ...(Option.isSome(localAppData) ? { localAppData: localAppData.value } : {}),
    })) {
      if (!(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))) continue;
      const raw = yield* fileSystem.readFileString(path).pipe(Effect.mapError(() => fail));
      const config = yield* Effect.try({
        try: () => Yaml.parse(raw),
        catch: () => fail,
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(TeaConfigSchema)),
        Effect.mapError(() => fail),
      );
      const entry = config.logins?.find(
        (item) => item.name === login && forgejoServerUrl(item.url) === forgejoServerUrl(baseUrl),
      );
      if (entry?.token) return entry.token;
      return yield* fail;
    }
    return yield* fail;
  });

  const gitAuthorization: NonNullable<ForgejoCli["Service"]["gitAuthorization"]> = Effect.fn(
    "ForgejoCli.gitAuthorization",
  )(function* (url) {
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      return undefined;
    const home = yield* HostProcess.HomeDirectory;
    const resolved = yield* resolveTarget({ cwd: home, reference: url.href }).pipe(
      Effect.asSome,
      // Git waits on this for any HTTPS host, so a stalled CLI must not hold it up.
      Effect.timeout("5 seconds"),
      // A server with no Forgejo login is another forge's; only a choice made in Settings
      // must not quietly fall back to Git's own credentials.
      Effect.catch((error) =>
        Effect.gen(function* () {
          const target = url.href.replace(/\.git\/?$/, "");
          if (!chosenForgejoLogin(yield* forgejoLoginsSetting, target))
            return Option.none<ForgejoRepository>();
          return yield* error._tag === "TimeoutError"
            ? new ForgejoCliError({
                command: "tea",
                cwd: home,
                detail: "Timed out checking the Forgejo login chosen in Settings.",
                cause: error,
              })
            : error;
        }),
      ),
    );
    if (Option.isNone(resolved) || !resolved.value.picked) return undefined;
    const { command, login, baseUrl } = resolved.value;
    // The token goes only below the login's own origin and mount, never over plain HTTP.
    const base = new URL(`${baseUrl}/`);
    if (
      base.protocol !== "https:" ||
      base.origin !== url.origin ||
      !url.pathname.startsWith(base.pathname)
    )
      return undefined;
    const token =
      command === "fj"
        ? (yield* readKeys(home)).hosts[login]?.token
        : yield* readTeaToken(home, login, baseUrl);
    if (!token)
      return yield* new ForgejoCliError({
        command: command ?? "tea",
        cwd: home,
        reason: "authentication",
        detail: "The chosen Forgejo login has no token.",
      });
    return Redacted.make(`AUTHORIZATION: basic ${Base64.encode(`x-access-token:${token}`)}`);
  });

  return ForgejoCli.of({
    execute,
    listLogins,
    getAccount,
    resolveRepository,
    api,
    gitAuthorization,
  });
});

export const layer = Layer.effect(ForgejoCli, make);
