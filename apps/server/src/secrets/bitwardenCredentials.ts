import type { BitwardenCredentials } from "@t3tools/secret-provider-bitwarden/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** The keychain entry `p0 secrets bitwarden set` writes. */
export const BITWARDEN_ACCESS_TOKEN_SECRET = "bitwarden-access-token";

// Not `bws`'s own names: people who export those for their agents keep them.
const ACCESS_TOKEN_VARIABLE = "P0CODE_BWS_ACCESS_TOKEN";
const SERVER_URL_VARIABLE = "P0CODE_BWS_SERVER_URL";

interface BitwardenHost {
  readonly accessToken?: Redacted.Redacted | undefined;
  readonly serverUrl?: string | undefined;
}

/** What the server's environment said about Bitwarden when it started. */
export const BitwardenHost = Context.Reference<BitwardenHost>("p0/secrets/BitwardenHost", {
  defaultValue: () => ({}),
});

/**
 * Reads the variables and removes them from `environment`, so agents and terminals started later
 * never inherit the token. Run it before anything copies the environment.
 */
export const takeBitwardenHost = (environment: NodeJS.ProcessEnv): BitwardenHost => {
  const accessToken = environment[ACCESS_TOKEN_VARIABLE]?.trim();
  const serverUrl = environment[SERVER_URL_VARIABLE]?.trim();
  delete environment[ACCESS_TOKEN_VARIABLE];
  delete environment[SERVER_URL_VARIABLE];
  return {
    accessToken: accessToken ? Redacted.make(accessToken) : undefined,
    serverUrl: serverUrl || undefined,
  };
};

const isHttpsUrl = (value: string) => URL.canParse(value) && new URL(value).protocol === "https:";

/** The host's token, or the one in the OS keychain. A token kept as a file is never used. */
export const makeBitwardenCredentials = Effect.gen(function* () {
  const { accessToken, serverUrl } = yield* BitwardenHost;
  const store = yield* ServerSecretStore.ServerSecretStore;

  const fromKeychain = store.get(BITWARDEN_ACCESS_TOKEN_SECRET).pipe(
    Effect.map(Option.map((bytes) => Redacted.make(new TextDecoder().decode(bytes)))),
    Effect.catch((error) =>
      Effect.logWarning("Could not read the Bitwarden access token", { error: error._tag }).pipe(
        Effect.as(Option.none<Redacted.Redacted>()),
      ),
    ),
  );

  return Effect.gen(function* () {
    if (serverUrl !== undefined && !isHttpsUrl(serverUrl)) {
      yield* Effect.logWarning(`${SERVER_URL_VARIABLE} must be an https:// address`);
      return Option.none<BitwardenCredentials>();
    }
    const token =
      accessToken !== undefined
        ? Option.some(accessToken)
        : store.storage?.backend === "keychain"
          ? yield* fromKeychain
          : Option.none<Redacted.Redacted>();
    return Option.map(token, (value): BitwardenCredentials => ({ accessToken: value, serverUrl }));
  });
});
