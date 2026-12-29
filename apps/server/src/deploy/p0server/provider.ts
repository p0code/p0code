/**
 * The built-in `p0server` deploy provider: a p0server on another machine, such as a VPS, builds
 * and runs the project. p0code packs the project folder and uploads it; p0server builds the
 * image there, deploys it and serves it at https://<app>.<base domain>. Link with a one-time
 * portal link or the connection line printed by `p0s connect`.
 */
import {
  type DeployAccountRef,
  type DeployDomain,
  type DeploymentState,
  DeployServerUpdateAttempt,
  type DeployServerUpdateResult,
  DeployStorage,
} from "@t3tools/contracts";
import {
  checkDeployProvider,
  type DeployProvider,
  type DeployProviderStorage,
  PluginError,
} from "@t3tools/plugin-api";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { BuiltinDeployProviderInfo } from "../BuiltinDeployProviders.ts";
import { makeDockerfileFor } from "../dockerfile.ts";
import { ConnectionJson } from "./portGrant.ts";
import { packContext } from "./pack.ts";

export const P0SERVER_PROVIDER_ID = "p0server" as const;

export const P0SERVER_PROVIDER_INFO: BuiltinDeployProviderInfo = {
  id: P0SERVER_PROVIDER_ID,
  label: "Your server (p0server)",
  icon: "server",
  version: "1.0.0",
  description:
    "Build and run projects on your own server with p0server. Each app gets its own HTTPS address.",
  supportedOperations: [
    "link",
    "unlink",
    "status",
    "list-projects",
    "deploy",
    "deployment-status",
    "logs",
    "rollback",
    "list-domains",
  ],
  // Empty like Docker's: clients from before `docker-app` reject an overview that lists it.
  supportedTargetKinds: [],
  supportedSourceKinds: ["local-build"],
};

export const P0SERVER_LINK_HINT =
  "In the p0server portal, open Settings → Connect p0code → Create pairing link and paste the link here. Or, on the server, run `sudo -u p0server p0s connect` and paste the line it prints.";

const BUILT_IMAGE_PREFIX = "p0s-build/";
const REQUEST_TIMEOUT = Duration.seconds(30);
const UPLOAD_TIMEOUT = Duration.minutes(10);
const LOG_LINES = 500;
const APPS = "/api/deploy/docker/apps";
const BUILDS = "/api/deploy/docker/builds";

interface Connection {
  readonly url: string;
  readonly token: string;
}

const decodeConnection = Schema.decodeEffect(ConnectionJson);
const encodeConnection = Schema.encodeEffect(ConnectionJson);

interface PairingLink {
  readonly url: string;
  readonly code: string;
}

/**
 * A portal pairing link, `https://p0s.example.com/#token=…`, as `p0s connect` prints it, or the address and a token
 * separated by a space. Plain http is only accepted for this machine.
 */
export const readConnectionLine = (
  text: string,
): Connection | PairingLink | { readonly problem: string } => {
  const trimmed = text.trim();
  if (trimmed === "") return { problem: P0SERVER_LINK_HINT };
  const [address = "", spaced] = trimmed.split(/\s+/, 2);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return {
      problem: `A p0server link starts with https:// and ends with #pair=… or #token=…. ${P0SERVER_LINK_HINT}`,
    };
  }
  const fragment = new URLSearchParams(url.hash.slice(1));
  if (fragment.has("pair")) {
    const code = fragment.get("pair") ?? "";
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      spaced !== undefined ||
      url.hash !== `#pair=${code}` ||
      !/^[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){2}$/.test(code)
    ) {
      return { problem: `Invalid pairing link. Copy the full HTTPS link. ${P0SERVER_LINK_HINT}` };
    }
    return { url: url.origin, code };
  }
  const token = spaced ?? fragment.get("token") ?? "";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return {
      problem:
        "p0server links over HTTPS only. Turn on TLS and an admin subdomain on the server (`p0s config set tls on`), then run `p0s connect` again.",
    };
  }
  if (token === "") {
    return { problem: "The link is missing its token or pairing code. Copy the whole link." };
  }
  return { url: url.origin, token };
};

const encodeEnvJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const encodeStorageJson = Schema.encodeEffect(Schema.fromJsonString(DeployStorage));

const requireName = (id: string) =>
  /^[a-z0-9][a-z0-9-]{0,47}$/.test(id)
    ? Effect.succeed(id)
    : Effect.fail(
        new PluginError({
          message: "App names use lowercase letters, digits and dashes (max 48).",
        }),
      );

const isHostname = (value: string) =>
  value.length <= 253 &&
  /[a-z]/.test(value.slice(value.lastIndexOf(".") + 1)) &&
  value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

const AppView = Schema.Struct({
  domains: Schema.optionalKey(Schema.Array(Schema.String)),
  storage: Schema.optionalKey(Schema.Array(Schema.String)),
  subdomain: Schema.optionalKey(Schema.String),
  oomKilled: Schema.optionalKey(Schema.Boolean),
  name: Schema.String,
  image: Schema.String,
  state: Schema.String,
  health: Schema.String,
  url: Schema.String,
});
type AppView = typeof AppView.Type;

const AppList = Schema.Struct({
  engine: Schema.Struct({
    available: Schema.Boolean,
    version: Schema.NullOr(Schema.String),
    message: Schema.NullOr(Schema.String),
  }),
  apps: Schema.Array(AppView),
});

const BuildView = Schema.Struct({
  httpsUnverified: Schema.optionalKey(Schema.Boolean),
  image: Schema.String,
  name: Schema.String,
  state: Schema.Literals(["queued", "building", "deploying", "ready", "failed"]),
  // Optional so a server that drops or renames it still reports the state.
  output: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
});

const DomainsView = Schema.Struct({
  target: Schema.String,
  domains: Schema.Array(
    Schema.Struct({ domain: Schema.String, ready: Schema.Boolean, message: Schema.String }),
  ),
});

const LogView = Schema.Struct({ lines: Schema.Array(Schema.String) });

type BuildView = typeof BuildView.Type;

// The Docker routes answer `{ message }`; the server routes answer `{ error }`.
const ErrorBody = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
});

/** p0server's messages are Go-style lowercase fragments; the UI shows sentences. */
const sentence = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?:]$/.test(capital) ? capital : `${capital}.`;
};

const clip = (text: string, length: number): string =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text;

/** Build output lines without BuildKit's `#5 0.300` step prefix. */
const outputLines = (output: string | undefined): ReadonlyArray<string> =>
  (output ?? "").split("\n").map((text) => text.replace(/^#\d+(?: \d+\.\d+)? ?/, "").trim());

/** The newest non-empty line of the build output. */
const lastOutputLine = (output: string | undefined): string | undefined => {
  const line = outputLines(output).findLast(
    (text) => text !== "" && text !== "DONE" && !/^DONE \d/.test(text),
  );
  return line === undefined ? undefined : clip(line, 160);
};

/** Docker's last `ERROR:` line, without its `failed to solve:` wrapping. */
const dockerError = (text: string | undefined): string | undefined =>
  outputLines(text)
    .findLast((line) => line.startsWith("ERROR:"))
    ?.replace(/^ERROR:\s*(failed to build:\s*)?(failed to solve:\s*)?/, "");

const failedStep = (cause: string | undefined) =>
  cause?.match(/process "\/bin\/sh -c (.*)" did not complete successfully: exit code: (\d+)/s);

/**
 * One line for a failed build: its first line and the command that failed, leaving the rest to
 * the logs. Older servers put the build output in `error`; newer ones keep it in `output`.
 */
export const buildFailureMessage = (build: BuildView): string => {
  // Newer servers point at the build output "below"; here that is the Logs button.
  const head = (build.error?.split("\n", 1)[0] ?? "")
    .trim()
    .replace(/\s*Check the build output\b.*$/i, "")
    .replace(/[.:]$/, "");
  const cause = dockerError(build.error);
  const step = failedStep(cause) ?? failedStep(dockerError(build.output));
  const reason =
    step?.[1] !== undefined && step[2] !== undefined
      ? `\`${clip(step[1].replaceAll('\\"', '"'), 120)}\` exited with code ${step[2]}`
      : cause === undefined || cause === head
        ? undefined
        : clip(cause, 200);
  const title = head === "" ? "The build failed" : head;
  const summary = reason === undefined ? title : `${title}: ${reason}`;
  return `${sentence(summary)} Open Logs for the build output.`;
};

/** What a build is doing, while it has not gone live yet. */
const buildProgress = (build: BuildView): string => {
  switch (build.state) {
    case "queued":
      return "Uploaded. Waiting for the server's previous build to finish.";
    case "building": {
      const line = lastOutputLine(build.output);
      return line === undefined ? "Building the image." : `Building: ${line}`;
    }
    default:
      return "Built. Starting the app.";
  }
};

/** The build output for the logs, with the failure reason once and only when it adds something. */
export const buildLogLines = (build: BuildView): ReadonlyArray<string> => {
  const output = (build.output ?? "").replace(/\n+$/, "");
  const lines = output === "" ? [] : output.split("\n");
  if (build.error === undefined) return lines;
  const [head = "", ...rest] = build.error.split("\n");
  const detail = rest.join("\n").trim();
  const covered = detail === "" || output.includes(detail);
  if (covered && output.includes(head.trim())) return lines;
  return [...lines, ...(lines.length === 0 ? [] : [""]), head, ...(covered ? [] : rest)];
};

const appNameOf = (image: string): string | null => {
  if (!image.startsWith(BUILT_IMAGE_PREFIX)) return null;
  const name = image.slice(BUILT_IMAGE_PREFIX.length).split(":")[0] ?? "";
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(name) ? name : null;
};

const memoryFailure = (app: AppView) =>
  app.oomKilled === true && ["restarting", "dead", "exited"].includes(app.state);

const stateOf = (app: AppView): DeploymentState => {
  if (memoryFailure(app)) return "error";
  if (app.state === "running") {
    return app.health === "starting" ? "building" : app.health === "unhealthy" ? "error" : "ready";
  }
  if (app.state === "created") return "building";
  return app.state === "exited" ? "canceled" : "error";
};

const appMessage = (app: AppView): string | undefined =>
  memoryFailure(app)
    ? "Docker reported an out-of-memory kill. Check host memory and the container memory limit before restarting."
    : app.state === "running"
      ? app.health === "unhealthy"
        ? "The app is running but failing its health check. Open Logs to see why."
        : app.health === "starting"
          ? "Waiting for the app's health check."
          : undefined
      : app.state === "created"
        ? "Starting the app."
        : app.state === "restarting"
          ? "The app keeps crashing and restarting. Open Logs to see why it exits."
          : app.state === "exited"
            ? "The app is stopped. Start it from your server's panel."
            : `The app is ${app.state}. Open Logs to see why.`;

/** The system error code (`ECONNREFUSED`, `CERT_HAS_EXPIRED`, …) under a failed request. */
const networkErrorCode = (error: unknown): string | undefined => {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    if ("code" in current && typeof current.code === "string") return current.code;
    current =
      "cause" in current && current.cause !== undefined
        ? current.cause
        : "reason" in current
          ? current.reason
          : undefined;
  }
  return undefined;
};

/** Why a request never got an answer, in terms of what to check. */
export const unreachableMessage = (host: string, code: string | undefined): string => {
  if (code !== undefined && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL/.test(code)) {
    return `${host} answered, but its HTTPS certificate is not valid (${code}). Turn on TLS on the server (\`p0s config set tls on\`) so Caddy gets a real certificate, then run \`p0s connect\` again.`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `${host} does not resolve. Check the address, and that its DNS record points at the server.`;
  }
  if (code === "ECONNREFUSED") {
    return `${host} refused the connection. Check that p0server and Caddy are running there (\`systemctl status p0server caddy\`).`;
  }
  return `Could not reach ${host}. Check the address, and that p0server is running there (\`systemctl status p0server\`).`;
};

/** Never carries the request: its headers hold the token. */
class P0ServerHttpError extends Schema.TaggedError<P0ServerHttpError>()("P0ServerHttpError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

/** Requests to a linked p0server with its stored token; the token never leaves this module. */
const makeP0ServerClient = Effect.fn("makeP0ServerClient")(function* (
  storage: DeployProviderStorage,
) {
  const http = yield* HttpClient.HttpClient;

  const storageKey = (account: DeployAccountRef) => `${account.accountId}:connection`;

  const readConnection = (account: DeployAccountRef) =>
    storage
      .get(storageKey(account))
      .pipe(
        Effect.flatMap((stored) =>
          Option.isNone(stored)
            ? Effect.fail(
                new PluginError({ message: `This server is not linked. ${P0SERVER_LINK_HINT}` }),
              )
            : decodeConnection(stored.value).pipe(
                Effect.mapError(
                  () =>
                    new PluginError({ message: `Link this server again. ${P0SERVER_LINK_HINT}` }),
                ),
              ),
        ),
      );

  // Never repeat a one-time exchange or include its response body in a diagnostic.
  const pair = Effect.fn("P0ServerDeployProvider.pair")(function* ({ url, code }: PairingLink) {
    const request = HttpClientRequest.post(`${url}/api/auth/pair`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ code }),
    );
    const response = yield* http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
        credentials: "omit",
      }),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError(
        () =>
          new PluginError({
            message: "Could not confirm pairing. Create a fresh pairing link and try again.",
          }),
      ),
    );
    if (response.status !== 200) {
      const message =
        response.status === 401
          ? "The pairing link is invalid, expired or already used. Create a new pairing link."
          : response.status === 429
            ? "Too many pairing attempts. Wait before creating a new pairing link."
            : `Pairing failed (HTTP ${response.status}). ${P0SERVER_LINK_HINT}`;
      return yield* new PluginError({ message });
    }
    const { token } = yield* HttpClientResponse.schemaBodyJson(
      Schema.Struct({ token: Schema.String.check(Schema.isPattern(/^p0s_[\w-]+$/)) }),
    )(response).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError(
        () =>
          new PluginError({
            message: "The server did not return a valid p0server token. Create a new pairing link.",
          }),
      ),
    );
    return { url, token };
  });

  const call = Effect.fn("P0ServerDeployProvider.call")(function* <S extends Schema.Top>(
    connection: Connection,
    request: HttpClientRequest.HttpClientRequest,
    schema: S,
    timeout: Duration.Duration = REQUEST_TIMEOUT,
  ) {
    const response = yield* http
      .execute(request.pipe(HttpClientRequest.bearerToken(connection.token)))
      .pipe(
        Effect.timeout(timeout),
        Effect.mapError(
          (error) =>
            new P0ServerHttpError({
              status: 0,
              message:
                error._tag === "TimeoutError"
                  ? `${new URL(connection.url).host} did not answer in time. The server may be busy or the connection slow; try again.`
                  : unreachableMessage(new URL(connection.url).host, networkErrorCode(error)),
            }),
        ),
      );
    if (response.status >= 400) {
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
        Effect.timeout(timeout),
        Effect.map(
          (value) => value.message ?? (typeof value.error === "string" ? value.error : undefined),
        ),
        Effect.map(Option.fromUndefinedOr),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      return yield* new P0ServerHttpError({
        status: response.status,
        message:
          response.status === 401
            ? `The server refused the token; it may have been revoked. ${P0SERVER_LINK_HINT}`
            : Option.match(body, {
                onNone: () =>
                  response.status === 404 || response.status === 405
                    ? `${new URL(connection.url).host} is not a p0server, or runs an older one. Check the address, or update p0server.`
                    : response.status === 507
                      ? "The server is out of disk space. Free some space on it, then deploy again."
                      : response.status === 413
                        ? "The project is too large for the server to take. Leave build outputs and dependency folders out with .dockerignore."
                        : response.status >= 502 && response.status <= 504
                          ? `${new URL(connection.url).host} answered ${response.status}: p0server is not answering behind Caddy. Check \`systemctl status p0server\` there.`
                          : `The server answered ${response.status}.`,
                onSome: sentence,
              }),
      });
    }
    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        () =>
          new P0ServerHttpError({
            status: response.status,
            message: `${new URL(connection.url).host} did not answer like p0server. Check the address, or update p0server.`,
          }),
      ),
    );
  });

  const domainsFor = Effect.fn("P0ServerDeployProvider.domainsFor")(function* (
    connection: Connection,
    app: AppView,
  ) {
    const name = app.name;
    const settingsUrl = `${connection.url}/#/apps/${encodeURIComponent(name)}/settings`;
    const domains: DeployDomain[] = [];
    if (app.url !== "") {
      const url = URL.parse(app.url);
      if (
        !url ||
        !["https:", "http:"].includes(url.protocol) ||
        url.origin !== app.url ||
        !isHostname(url.hostname)
      ) {
        return yield* new PluginError({ message: "The server returned an invalid app address." });
      }
      // A subdomain can have two labels. Never guess the base from the app name or portal host.
      const prefix =
        app.subdomain && app.subdomain.split(".").length <= 2 ? app.subdomain + "." : "";
      const base =
        prefix && url.hostname.startsWith(prefix) ? url.hostname.slice(prefix.length) : "";
      domains.push({
        name: url.hostname,
        kind: "generated",
        url: app.url,
        settingsUrl,
        ...(url.protocol === "https:" && base.includes(".") && isHostname("cname." + base)
          ? { cnameTarget: "cname." + base }
          : {}),
      });
    }
    if (!app.domains?.length) return domains;
    // Older servers expose attachments only. A failed probe must not hide them, especially
    // after an action has already succeeded.
    const checks = yield* Effect.result(
      call(
        connection,
        HttpClientRequest.get(`${connection.url}${APPS}/${name}/domains`),
        DomainsView,
      ),
    );
    const byHost = Result.isSuccess(checks)
      ? new Map(checks.success.domains.map((check) => [check.domain, check]))
      : undefined;
    for (const host of app.domains) {
      if (!isHostname(host))
        return yield* new PluginError({
          message: "The server returned an invalid custom domain.",
        });
      const check = byHost?.get(host);
      domains.push({
        name: host,
        kind: "custom",
        url: "https://" + host,
        settingsUrl,
        ...(check
          ? { verified: check.ready, message: check.message }
          : Result.isFailure(checks) && checks.failure.status !== 404
            ? { message: `Domain check failed: ${checks.failure.message}` }
            : {}),
      });
    }
    return domains;
  });

  return { storageKey, readConnection, call, pair, domainsFor };
});

const toPluginError = (error: P0ServerHttpError | PluginError) =>
  error._tag === "P0ServerHttpError" ? new PluginError({ message: error.message }) : error;

export const makeP0ServerDeployProvider = Effect.fn("makeP0ServerDeployProvider")(function* (
  storage: DeployProviderStorage,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dockerfileFor = makeDockerfileFor(fs, path);
  const { storageKey, readConnection, call, pair, domainsFor } = yield* makeP0ServerClient(storage);

  const get = <S extends Schema.Top>(connection: Connection, route: string, schema: S) =>
    call(connection, HttpClientRequest.get(`${connection.url}${route}`), schema);

  const listApps = (connection: Connection) => get(connection, APPS, AppList);

  const appOf = (connection: Connection, name: string) =>
    get(connection, `${APPS}/${name}`, Schema.Struct({ app: AppView })).pipe(
      Effect.map((detail) => Option.some(detail.app)),
      Effect.catchIf(
        (error: P0ServerHttpError) => error.status === 404,
        () => Effect.succeed(Option.none<AppView>()),
      ),
    );

  const buildOf = (connection: Connection, image: string) =>
    get(connection, `${BUILDS}?image=${encodeURIComponent(image)}`, BuildView).pipe(
      Effect.asSome,
      // A server without this build on record (older, or it has been pruned) leaves the app to say whether it went live.
      Effect.catchIf(
        (error: P0ServerHttpError) => error.status === 404,
        () => Effect.succeed(Option.none<BuildView>()),
      ),
    );

  const provider: DeployProvider = {
    link: Effect.fn("P0ServerDeployProvider.link")(function* (input) {
      const line = readConnectionLine(input.token ?? "");
      if ("problem" in line) {
        return yield* new PluginError({ message: line.problem });
      }
      const connection = "code" in line ? yield* pair(line) : line;
      const redact = (message: string) => {
        const safe = message.replaceAll(connection.token, "[redacted]");
        return "code" in line ? safe.replaceAll(line.code, "[redacted]") : safe;
      };
      const list = yield* listApps(connection).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) => new PluginError({ message: redact(error.message) })),
      );
      const encoded = yield* encodeConnection(connection).pipe(
        Effect.mapError(() => new PluginError({ message: "Could not save the connection." })),
      );
      yield* storage.set(storageKey(input.account), encoded);
      const host = new URL(connection.url).host;
      return {
        _tag: "linked" as const,
        accountLabel: host,
        ...(list.engine.available
          ? {}
          : {
              warnings: [
                {
                  code: "docker-unavailable",
                  message: redact(list.engine.message ?? "Docker is not available on the server."),
                },
              ],
            }),
      };
    }),
    unlink: (account) => storage.remove(storageKey(account)),
    status: (account) =>
      readConnection(account).pipe(
        Effect.flatMap((connection) =>
          listApps(connection).pipe(
            Effect.map((list) => ({
              state: list.engine.available ? ("linked" as const) : ("error" as const),
              accountLabel: new URL(connection.url).host,
              identity: connection.url,
              message: list.engine.available
                ? null
                : (list.engine.message ?? "Docker is not available on the server."),
            })),
            Effect.catch((error) =>
              Effect.succeed({
                state: error.status === 401 ? ("expired" as const) : ("error" as const),
                accountLabel: new URL(connection.url).host,
                identity: connection.url,
                message: error.message,
              }),
            ),
          ),
        ),
        Effect.orElseSucceed(() => ({
          state: "unlinked" as const,
          accountLabel: null,
          message: null,
        })),
      ),
    listProjects: (account) =>
      readConnection(account).pipe(
        Effect.flatMap((connection) => listApps(connection).pipe(Effect.mapError(toPluginError))),
        Effect.map((list) =>
          list.apps.map((app) => ({
            id: app.name,
            name: app.name,
            kind: "docker-app" as const,
            ...(app.url === "" ? {} : { url: app.url }),
          })),
        ),
      ),
    deploy: Effect.fn("P0ServerDeployProvider.deploy")(function* (input) {
      const name = yield* requireName(input.target.id);
      const context = input.source.directory ?? input.source.projectRoot;
      if (input.source.kind !== "local-build" || context === undefined) {
        return yield* new PluginError({
          message: "p0server builds the project folder; choose Local build.",
        });
      }
      const connection = yield* readConnection(input.account);
      const dockerfile = yield* dockerfileFor(context);
      const relativeDockerfile = path.relative(context, dockerfile).split(path.sep).join("/");
      const archive = yield* Effect.tryPromise({
        try: () => packContext(context, relativeDockerfile),
        catch: (cause) =>
          new PluginError({
            message: cause instanceof Error ? cause.message : "Could not pack the project.",
          }),
      });
      const env = input.envVars ?? {};
      const envJson = yield* encodeEnvJson(env).pipe(
        Effect.mapError(() => new PluginError({ message: "Could not encode the variables." })),
      );
      const query = new URLSearchParams({ name, dockerfile: relativeDockerfile });
      // Older servers ignore unknown headers. Never let them accept a build that needs storage.
      const foldersJson =
        input.storage === undefined
          ? undefined
          : yield* encodeStorageJson(input.storage).pipe(
              Effect.mapError(
                () => new PluginError({ message: "Could not encode the storage folders." }),
              ),
            );
      const route = foldersJson === undefined ? BUILDS : `${BUILDS}/with-storage`;
      const request = HttpClientRequest.post(`${connection.url}${route}?${query}`).pipe(
        HttpClientRequest.bodyUint8Array(archive, "application/gzip"),
        HttpClientRequest.setHeaders({
          ...(Object.keys(env).length === 0
            ? {}
            : { "x-deploy-env": Buffer.from(envJson).toString("base64") }),
          ...(foldersJson === undefined
            ? {}
            : { "x-deploy-storage": Buffer.from(foldersJson).toString("base64") }),
        }),
      );
      const started = yield* call(connection, request, BuildView, UPLOAD_TIMEOUT).pipe(
        foldersJson === undefined
          ? (upload) => upload
          : Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) =>
          foldersJson !== undefined && (error.status === 404 || error.status === 405)
            ? new PluginError({
                message: "Update p0server to deploy with persistent folders, then try again.",
              })
            : toPluginError(error),
        ),
      );
      return { deploymentId: started.image };
    }),
    deploymentStatus: Effect.fn("P0ServerDeployProvider.deploymentStatus")(function* (input) {
      const name = appNameOf(input.deploymentId);
      if (name === null) {
        return yield* new PluginError({ message: "Unknown p0server deployment." });
      }
      const connection = yield* readConnection(input.account);
      const build = yield* buildOf(connection, input.deploymentId);
      if (Option.isSome(build) && build.value.state !== "ready") {
        if (build.value.state !== "failed") {
          return {
            deploymentId: input.deploymentId,
            state: "building" as const,
            message: buildProgress(build.value),
          };
        }
        // A failed build never replaces the running app, so say the old one still answers.
        const live = yield* appOf(connection, name).pipe(
          Effect.orElseSucceed(() => Option.none<AppView>()),
        );
        const stillServing =
          Option.isSome(live) &&
          live.value.image !== input.deploymentId &&
          live.value.state === "running";
        return {
          deploymentId: input.deploymentId,
          state: "error" as const,
          message: stillServing
            ? `${buildFailureMessage(build.value)} The previous deploy is still live.`
            : buildFailureMessage(build.value),
        };
      }
      const app = yield* appOf(connection, name);
      if (Option.isNone(app)) {
        return {
          deploymentId: input.deploymentId,
          state: "canceled" as const,
          message: "The app was removed from the server.",
        };
      }
      if (app.value.image !== input.deploymentId) {
        return {
          deploymentId: input.deploymentId,
          state: "canceled" as const,
          message: "Another deploy or a rollback replaced this one.",
        };
      }
      const message =
        appMessage(app.value) ??
        (Option.isSome(build) && build.value.httpsUnverified
          ? "HTTPS was not verified at deploy time. Check the link and certificate in p0server Sites."
          : undefined);
      return {
        deploymentId: input.deploymentId,
        state: stateOf(app.value),
        ...(app.value.storage === undefined ? {} : { storage: app.value.storage }),
        ...(app.value.url === "" ? {} : { url: app.value.url }),
        ...(message === undefined ? {} : { message }),
      };
    }, Effect.mapError(toPluginError)),
    logs: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const name = appNameOf(input.deploymentId);
          if (name === null) {
            return yield* new PluginError({ message: "Unknown p0server deployment." });
          }
          const connection = yield* readConnection(input.account);
          const build = yield* buildOf(connection, input.deploymentId);
          // Until it is live, the build output is what explains this deploy.
          if (Option.isSome(build) && build.value.state !== "ready") {
            return Stream.fromIterable(buildLogLines(build.value));
          }
          const logs = yield* get(connection, `${APPS}/${name}/logs?lines=${LOG_LINES}`, LogView);
          return Stream.fromIterable(logs.lines);
        }).pipe(Effect.mapError(toPluginError)),
      ),
    // p0server keeps one previous image per app, so Roll back always means "the one before".
    rollback: Effect.fn("P0ServerDeployProvider.rollback")(function* (input) {
      const name = yield* requireName(input.target.id);
      const connection = yield* readConnection(input.account);
      const app = yield* call(
        connection,
        HttpClientRequest.post(`${connection.url}${APPS}/${name}/actions`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ action: "rollback" }),
        ),
        AppView,
        Duration.minutes(5),
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "P0ServerHttpError" && /no previous deployment/i.test(error.message)
            ? new PluginError({
                message: "There is no earlier deploy of this app to roll back to.",
              })
            : error._tag === "P0ServerHttpError" && error.status === 404
              ? new PluginError({
                  message: `The app "${name}" is not on your server anymore. Deploy it again.`,
                })
              : toPluginError(error),
        ),
      );
      return { deploymentId: app.image, ...(app.url === "" ? {} : { url: app.url }) };
    }),
    listDomains: Effect.fn("P0ServerDeployProvider.listDomains")(function* (input) {
      const name = yield* requireName(input.target.id);
      const connection = yield* readConnection(input.account);
      const detail = yield* appOf(connection, name);
      if (Option.isNone(detail) || detail.value.name !== name) {
        return yield* new PluginError({
          message: `Could not find the app "${name}" on this server.`,
        });
      }
      return yield* domainsFor(connection, detail.value);
    }, Effect.mapError(toPluginError)),
    setEnv: () =>
      Effect.fail(
        new PluginError({
          message:
            "Set this app's variables in your server's web panel, or pass them when deploying.",
        }),
      ),
  };

  return checkDeployProvider(
    {
      id: P0SERVER_PROVIDER_INFO.id,
      label: P0SERVER_PROVIDER_INFO.label,
      icon: P0SERVER_PROVIDER_INFO.icon,
    },
    provider,
  );
});

export interface P0ServerDomainChange {
  readonly action: "add" | "remove";
  readonly domain: string;
}

/** Attaches or detaches one hostname; the user still owns its DNS record. */
export const makeP0ServerDomains = Effect.fn("makeP0ServerDomains")(function* (
  storage: DeployProviderStorage,
) {
  const { readConnection, call, domainsFor } = yield* makeP0ServerClient(storage);
  return Effect.fn("P0ServerDomains.change")(function* (
    account: DeployAccountRef,
    app: string,
    change: P0ServerDomainChange,
  ) {
    yield* requireName(app);
    const connection = yield* readConnection(account);
    const updated = yield* call(
      connection,
      HttpClientRequest.post(`${connection.url}${APPS}/${app}/actions`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          action: `${change.action}-domain`,
          domain: change.domain,
        }),
      ),
      AppView,
    ).pipe(
      Effect.mapError((error) =>
        error.status === 404
          ? new PluginError({
              message: `The app "${app}" is not on your server. Deploy it first, then add the domain.`,
            })
          : /signed-in portal/.test(error.message)
            ? new PluginError({
                message:
                  "This p0server only takes domain changes in its web panel. Update p0server, or make the change there.",
              })
            : toPluginError(error),
      ),
    );
    if (updated.name !== app)
      return yield* new PluginError({
        message: "The server returned a different app after the domain change.",
      });
    return yield* domainsFor(connection, updated);
  });
});
export type P0ServerDomains = Effect.Success<ReturnType<typeof makeP0ServerDomains>>;

export const makeP0ServerAddStorage = Effect.fn("makeP0ServerAddStorage")(function* (
  storage: DeployProviderStorage,
) {
  const { readConnection, call } = yield* makeP0ServerClient(storage);
  return Effect.fn("P0Server.addStorage")(function* (
    account: DeployAccountRef,
    app: string,
    path: string,
  ) {
    yield* requireName(app);
    const connection = yield* readConnection(account);
    const updated = yield* call(
      connection,
      HttpClientRequest.post(`${connection.url}${APPS}/${app}/storage`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ path }),
      ),
      AppView,
      Duration.minutes(6),
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
        credentials: "omit",
      }),
      Effect.mapError((error) =>
        error.status === 404 || error.status === 405
          ? new PluginError({
              message:
                "Check the app name and update p0server to add storage to an existing app. Do not redeploy until the folder is persistent.",
            })
          : error.status === 507
            ? new PluginError({
                message:
                  "Free disk space on p0server, then retry adding the folder before deploying.",
              })
            : toPluginError(error),
      ),
    );
    if (updated.name !== app || !updated.storage?.includes(path)) {
      return yield* new PluginError({
        message:
          "p0server did not confirm the requested folder on this app. Check storage before deploying.",
      });
    }
    return updated.storage;
  });
});

const SERVER = "/api/deploy/server";
const UPDATE_POLL_INTERVAL = Duration.seconds(3);
const UPDATE_POLL_REQUEST_TIMEOUT = Duration.seconds(10);
/** The p0server contract's window. A slower install or rollback still settles; the next status refresh shows it. */
const UPDATE_DEADLINE_MINUTES = 3;
const STATUS_TIMEOUT = Duration.seconds(10);

const ServerView = Schema.Struct({
  version: Schema.String,
  canUpdate: Schema.Boolean,
  update: Schema.optionalKey(DeployServerUpdateAttempt),
});
type ServerView = typeof ServerView.Type;

const P0SERVER_REINSTALL_HINT = "Re-run the installer once to enable updates from p0code.";

const bare = (version: string) => version.trim().replace(/^v/, "");
const retryableUpdateStatus = (status: number) =>
  status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;

/** What a linked p0server says about its own release; it never fails for an unreachable box. */
export interface P0ServerHostStatus {
  readonly host: string;
  readonly version: string | null;
  readonly canUpdate: boolean;
  readonly update?: DeployServerUpdateAttempt;
  readonly problem?: string;
}

export interface P0ServerUpdates {
  readonly status: (account: DeployAccountRef) => Effect.Effect<P0ServerHostStatus, PluginError>;
  /** Asks the server to install `version`, then waits until it runs it, fails, or runs out of time. */
  readonly update: (
    account: DeployAccountRef,
    version: string,
  ) => Effect.Effect<DeployServerUpdateResult, PluginError>;
}

/**
 * The update outcome a status answer settles, if it settles one. Only the running version proves
 * success: the status file outlives manual installs, so a `done` record can be stale.
 */
const settledUpdate = (
  view: ServerView,
  target: string,
): { readonly done: true } | { readonly failed: string } | null => {
  if (bare(view.version) === target) return { done: true };
  if (view.update === undefined || bare(view.update.target ?? "") !== target) return null;
  if (view.update.state === "failed") {
    return {
      failed: [
        sentence(
          view.update.error ?? "The update failed and the server went back to its previous version",
        ),
        view.update.output?.slice(-16_384),
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  return null;
};

export const makeP0ServerUpdates = Effect.fn("makeP0ServerUpdates")(function* (
  storage: DeployProviderStorage,
) {
  const { readConnection, call } = yield* makeP0ServerClient(storage);

  const view = (connection: Connection, timeout: Duration.Duration) =>
    call(connection, HttpClientRequest.get(`${connection.url}${SERVER}`), ServerView, timeout);

  const status = Effect.fn("P0ServerUpdates.status")(function* (account: DeployAccountRef) {
    const connection = yield* readConnection(account);
    const host = new URL(connection.url).host;
    return yield* view(connection, STATUS_TIMEOUT).pipe(
      Effect.map((answer): P0ServerHostStatus => {
        const { output: _output, ...attempt } = answer.update ?? {};
        return {
          host,
          version: bare(answer.version),
          canUpdate: answer.canUpdate,
          ...(answer.update === undefined
            ? {}
            : { update: { ...attempt, state: answer.update.state } }),
        };
      }),
      Effect.catch((error) =>
        // A p0server from before self-update has no such route; the installer brings both.
        Effect.succeed<P0ServerHostStatus>(
          error.status === 404 || error.status === 405
            ? { host, version: null, canUpdate: false }
            : { host, version: null, canUpdate: false, problem: error.message },
        ),
      ),
    );
  });

  /**
   * Polls through the restart: no answer or a 5xx is the gap while the service comes back.
   * `unconfirmed` is the error for a start the server never acknowledged: p0server queues a request
   * before answering, so a live answer without a pending or running attempt means it never arrived.
   */
  const waitFor = Effect.fn("P0ServerUpdates.waitFor")(function* (
    connection: Connection,
    target: string,
    unconfirmed?: string,
  ) {
    while (true) {
      yield* Effect.sleep(UPDATE_POLL_INTERVAL);
      const answer = yield* Effect.result(view(connection, UPDATE_POLL_REQUEST_TIMEOUT));
      if (Result.isSuccess(answer)) {
        const settled = settledUpdate(answer.success, target);
        if (settled !== null) {
          if ("failed" in settled) return yield* new PluginError({ message: settled.failed });
          return;
        }
        const ongoing = answer.success.update;
        if (
          ongoing !== undefined &&
          (ongoing.state === "pending" || ongoing.state === "running") &&
          ongoing.target !== undefined &&
          bare(ongoing.target) !== target
        ) {
          return yield* new PluginError({
            message: `An update to ${ongoing.target} is already running.`,
          });
        }
        if (
          unconfirmed !== undefined &&
          !(
            (ongoing?.state === "pending" || ongoing?.state === "running") &&
            bare(ongoing.target ?? "") === target
          )
        ) {
          return yield* new PluginError({ message: unconfirmed });
        }
      } else if (!retryableUpdateStatus(answer.failure.status) && answer.failure.status >= 400) {
        return yield* new PluginError({ message: answer.failure.message });
      }
    }
  });

  const update = Effect.fn("P0ServerUpdates.update")(function* (
    account: DeployAccountRef,
    version: string,
  ) {
    const target = bare(version);
    const connection = yield* readConnection(account);
    const started = yield* call(
      connection,
      HttpClientRequest.post(`${connection.url}${SERVER}/update`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ version: target }),
      ),
      DeployServerUpdateAttempt,
    ).pipe(
      Effect.map((attempt) =>
        attempt.state === "done" ? ("current" as const) : ("started" as const),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.status === 404 || error.status === 405 || error.status === 501) {
            return yield* new PluginError({
              message: P0SERVER_REINSTALL_HINT,
            });
          }
          // Another client started this same update; follow it instead of failing.
          if (error.status === 409) {
            const now = yield* view(connection, STATUS_TIMEOUT).pipe(Effect.option);
            if (Option.isNone(now)) return { unconfirmed: error.message };
            // The other update can finish between the 409 and this read.
            if (bare(now.value.version) === target) return "current" as const;
            const ongoing = now.value.update;
            if (
              (ongoing?.state === "pending" || ongoing?.state === "running") &&
              bare(ongoing.target ?? "") === target
            ) {
              return "started" as const;
            }
          }
          // A restart can consume the accepted response; observe the result without repeating POST.
          if (
            error.status === 0 ||
            (error.status >= 502 && error.status <= 504) ||
            error.status === 200 ||
            error.status === 202
          ) {
            return {
              unconfirmed: `The update request did not reach ${new URL(connection.url).host}. Try again.`,
            };
          }
          return yield* new PluginError({ message: error.message });
        }),
      ),
    );
    if (started === "current") return { status: "current" as const, version: target };
    yield* waitFor(
      connection,
      target,
      typeof started === "object" ? started.unconfirmed : undefined,
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.minutes(UPDATE_DEADLINE_MINUTES),
        orElse: () =>
          Effect.fail(
            new PluginError({
              message: `${new URL(connection.url).host} did not come back on ${target} within ${UPDATE_DEADLINE_MINUTES} minutes. It may still be updating. Check \`journalctl -u p0server\` there.`,
            }),
          ),
      }),
    );
    return { status: "updated" as const, version: target };
  });

  return { status, update } satisfies P0ServerUpdates;
});
