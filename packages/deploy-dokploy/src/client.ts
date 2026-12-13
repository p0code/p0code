import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

export const Application = Schema.Struct({ applicationId: Schema.String, name: Schema.String });
export const Environment = Schema.Struct({
  environmentId: Schema.String,
  name: Schema.String,
  applications: Schema.Array(Application),
  isDefault: Schema.optionalKey(Schema.Boolean),
});
export const Project = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
  environments: Schema.Array(Environment),
});
export const Deployment = Schema.Struct({
  deploymentId: Schema.String,
  status: Schema.NullOr(Schema.Literals(["running", "done", "error", "cancelled"])),
  createdAt: Schema.String,
});
export const AppDetail = Schema.Struct({
  applicationId: Schema.String,
  domains: Schema.Array(
    Schema.Struct({
      host: Schema.String,
      https: Schema.Boolean,
      path: Schema.optionalKey(Schema.NullOr(Schema.String)),
      enabled: Schema.optionalKey(Schema.Boolean),
      domainType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

export class UploadUncertainError extends Schema.TaggedError<UploadUncertainError>()(
  "UploadUncertainError",
  {},
) {}
const isPluginError = Schema.is(PluginError);

export const validateOrigin = (value: string | undefined) =>
  Effect.try({
    try: () => {
      const url = new URL(value?.trim() ?? "");
      const local =
        url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(url.hostname);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
        throw new Error("protocol");
      }
      if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
        throw new Error("origin");
      return url.origin;
    },
    catch: () =>
      new PluginError({
        message:
          "Enter a Dokploy origin URL, for example https://dokploy.example.com. HTTP is allowed only on localhost; omit paths, credentials, query strings and fragments.",
      }),
  });

export const makeClient = (
  http: HttpClient.HttpClient,
  origin: string,
  key: string,
  onUnauthorized: Effect.Effect<void, PluginError> = Effect.void,
) => {
  const request = Effect.fn("Dokploy.request")(
    function* <A>(
      method: "GET" | "POST",
      endpoint: string,
      schema: Schema.Codec<A, unknown>,
      input?: Record<string, unknown> | FormData,
    ) {
      let req = HttpClientRequest.make(method)(`${origin}/api/${endpoint}`);
      const upload = input instanceof FormData;
      if (input instanceof FormData) req = HttpClientRequest.bodyFormData(req, input);
      else if (input !== undefined && method === "POST")
        req = yield* HttpClientRequest.bodyJson(req, input).pipe(
          Effect.mapError(() => new PluginError({ message: "Could not encode Dokploy request." })),
        );
      else if (input !== undefined)
        req = HttpClientRequest.setUrlParams(
          req,
          Object.fromEntries(Object.entries(input).map(([name, value]) => [name, String(value)])),
        );
      // Do not follow redirects: the API key is scoped to the origin the person entered.
      const response = yield* http.execute(HttpClientRequest.setHeader(req, "x-api-key", key)).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(
          () =>
            new PluginError({
              message:
                "Dokploy is unreachable or timed out. Check the URL, certificate and server connection.",
              ...(upload ? { cause: new UploadUncertainError({}) } : {}),
            }),
        ),
      );
      if (response.status === 401) yield* onUnauthorized;
      if (response.status === 401 || response.status === 403)
        return yield* new PluginError({
          message:
            "Dokploy rejected the API key or denied this operation. Check the key and its project permissions.",
        });
      if (response.status === 404 || response.status === 405)
        return yield* new PluginError({
          message:
            "This is not a compatible Dokploy API, or this Dokploy version lacks the requested operation. Update Dokploy and check the origin URL.",
        });
      if (response.status < 200 || response.status >= 300)
        return yield* new PluginError({
          message:
            response.status === 429
              ? "Dokploy is rate limited. Wait before trying again."
              : `Dokploy returned HTTP ${response.status}. Check the application in Dokploy.`,
          ...(upload && response.status >= 500 ? { cause: new UploadUncertainError({}) } : {}),
        });
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(
          () =>
            new PluginError({
              message:
                "The server returned an unexpected response. Check that the URL points to a compatible Dokploy server.",
              ...(upload ? { cause: new UploadUncertainError({}) } : {}),
            }),
        ),
      );
    },
    (effect, _method, _endpoint, _schema, input) =>
      effect.pipe(
        Effect.timeout(input instanceof FormData ? "10 minutes" : "30 seconds"),
        Effect.mapError((error) =>
          isPluginError(error)
            ? error
            : new PluginError({
                message:
                  "Dokploy is unreachable or timed out. Check the URL, certificate and server connection.",
                ...(input instanceof FormData ? { cause: new UploadUncertainError({}) } : {}),
              }),
        ),
      ),
  );
  return {
    origin,
    projects: () => request("GET", "project.all", Schema.Array(Project), undefined),
    createProject: (name: string) =>
      request(
        "POST",
        "project.create",
        Schema.Struct({
          project: Schema.Struct({ projectId: Schema.String }),
          environment: Schema.Struct({ environmentId: Schema.String }),
        }),
        { name },
      ),
    createApplication: (name: string, environmentId: string) =>
      request("POST", "application.create", Application, {
        name,
        environmentId,
        sourceType: "drop",
      }),
    application: (applicationId: string) =>
      request("GET", "application.one", AppDetail, { applicationId }),
    deployments: (applicationId: string) =>
      request("GET", "deployment.all", Schema.Array(Deployment), { applicationId }),
    buildType: (applicationId: string, dockerfile: boolean) =>
      request("POST", "application.saveBuildType", Schema.Literal(true), {
        applicationId,
        buildType: dockerfile ? "dockerfile" : "nixpacks",
        dockerfile: "Dockerfile",
        dockerContextPath: ".",
        dockerBuildStage: null,
        herokuVersion: "24",
        railpackVersion: "0.15.4",
      }),
    upload: (applicationId: string, bytes: Uint8Array) => {
      const data = new FormData();
      data.set("applicationId", applicationId);
      data.set("dropBuildPath", ".");
      data.set(
        "zip",
        new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
        "project.zip",
      );
      return request("POST", "application.dropDeployment", Schema.Literal(true), data);
    },
    logs: (deploymentId: string) =>
      request("GET", "deployment.readLogs", Schema.String, { deploymentId, tail: 10000 }),
  };
};
