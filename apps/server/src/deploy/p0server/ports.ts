import { PluginError } from "@t3tools/plugin-api";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  portConnection,
  isPortGrant,
  portGrantSecret,
  p0serverConnectionSecret,
} from "./portGrant.ts";

const HostPort = Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 }));
const ContainerPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
export const PortChange = Schema.Struct({
  action: Schema.Literals(["open", "close"]),
  hostPort: HostPort,
  containerPort: Schema.optionalKey(ContainerPort),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
});
export type PortChange = typeof PortChange.Type;

const Decision = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
  app: Schema.String,
  action: PortChange.fields.action,
  hostPort: HostPort,
  containerPort: ContainerPort,
  status: Schema.Literals(["pending", "applied", "denied", "failed", "expired", "cancelled"]),
  expiresAt: Schema.String.check(Schema.isPattern(/^[0-9T:.+Z-]+$/)),
});
const State = Schema.Struct({
  open: Schema.Array(
    Schema.Struct({
      hostPort: HostPort,
      containerPort: ContainerPort,
      protocol: Schema.Literal("tcp"),
      address: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9.-]+:[0-9]+$/)),
    }),
  ),
  requests: Schema.Array(Decision),
});
export const PortResult = Schema.Union([
  Schema.Struct({ ...State.fields, reviewUrl: Schema.String }),
  Schema.Struct({ request: Decision, reviewUrl: Schema.String }),
]);
export type PortResult = typeof PortResult.Type;

const error = (message: string) => new PluginError({ message });

export const makePorts = Effect.fn("P0Server.makePorts")(function* () {
  const http = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const storageError = () => error("Could not read the p0server credentials.");
  const call = Effect.fn("P0Server.ports")(function* (
    accountId: string,
    app: string,
    change: PortChange | undefined,
    allowGrant: boolean,
  ): Effect.fn.Return<PortResult, PluginError> {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(app)) {
      return yield* error("Choose a valid p0server app first.");
    }
    const stored = yield* secrets
      .get(p0serverConnectionSecret(accountId))
      .pipe(Effect.mapError(storageError));
    if (Option.isNone(stored)) return yield* error("Link this p0server account first.");
    const connection = portConnection(stored.value);
    if (!connection) return yield* error("Public ports require an HTTPS p0server connection.");
    const { url, token } = connection;
    const path = `${url}/api/deploy/docker/apps/${app}/ports`;
    const reviewUrl = `${url}/#/apps/${app}/ports`;
    let request =
      change === undefined
        ? HttpClientRequest.get(path)
        : HttpClientRequest.post(path).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              action: change.action,
              hostPort: change.hostPort,
              containerPort: change.containerPort,
              reason: change.reason,
            }),
          );
    if (change && allowGrant && secrets.storage?.backend === "keychain") {
      const saved = yield* secrets
        .get(portGrantSecret(accountId))
        .pipe(Effect.mapError(storageError));
      if (Option.isSome(saved)) {
        const binding = yield* digest
          .digestHex(Digest.sha256, stored.value)
          .pipe(Effect.mapError(storageError));
        const [expected, grant = ""] = new TextDecoder().decode(saved.value).split(":");
        if (expected === binding && isPortGrant(grant)) {
          request = HttpClientRequest.setHeader(request, "P0server-Port-Grant", grant);
        }
      }
    }
    const response = yield* http.execute(HttpClientRequest.bearerToken(request, token)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
        credentials: "omit",
      }),
      Effect.updateService(Headers.CurrentRedactedNames, (names) => [
        ...names,
        "p0server-port-grant",
      ]),
      Effect.timeout(change ? "6 minutes" : "30 seconds"),
      Effect.mapError(() => error("Could not reach p0server. Check port status before retrying.")),
    );
    // Neither response bodies on errors nor free-form fields in the request history belong in agent output.
    if (response.status !== 200 && !(change && response.status === 202)) {
      return yield* error(
        response.status === 403
          ? "The port grant was refused. Replace it or remove it to request human review."
          : response.status === 401
            ? "Link the p0server account again."
            : response.status === 404
              ? "Check the app name and update p0server to a version with public ports."
              : response.status === 409
                ? "The port is reserved, already in use or already in the requested state. Check port status."
                : "p0server refused the port request. Check the app’s Ports tab.",
      );
    }
    const invalid = () =>
      error("Unexpected port response. Check the app’s Ports tab before retrying.");
    if (change) {
      const decision = yield* HttpClientResponse.schemaBodyJson(Decision)(response).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError(invalid),
      );
      if (
        decision.app !== app ||
        decision.action !== change.action ||
        decision.hostPort !== change.hostPort ||
        (change.action === "open" &&
          decision.containerPort !== (change.containerPort ?? change.hostPort)) ||
        (response.status === 200 && !request.headers["p0server-port-grant"]) ||
        decision.status !== (response.status === 202 ? "pending" : "applied")
      )
        return yield* invalid();
      return { reviewUrl, request: decision };
    }
    const state = yield* HttpClientResponse.schemaBodyJson(State)(response).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(invalid),
    );
    if (state.requests.some((r) => r.app !== app)) return yield* invalid();
    return { reviewUrl, ...state };
  });
  return call;
});
