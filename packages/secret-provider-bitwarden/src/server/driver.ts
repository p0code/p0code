import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";

import { definition } from "../shared/definition.ts";

const BITWARDEN_BINARY = "bws";
const READ_TIMEOUT = Duration.seconds(45);

/** Where the server's host signs in. Never part of settings. */
export interface BitwardenCredentials {
  readonly accessToken: Redacted.Redacted;
  /** Another Bitwarden server, such as the EU cloud or a self-hosted one. */
  readonly serverUrl?: string | undefined;
}

// `bws` gets only what it needs to start and reach the network, so no other `BWS_*` variable
// or server credential goes along.
const FORWARDED_VARIABLES = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

const SecretOutput = Schema.fromJsonString(
  Schema.Struct({ id: Schema.String, value: Schema.String }),
);
const decodeSecretOutput = Schema.decodeOption(SecretOutput);

const readOne = Effect.fn("BitwardenDriver.readOne")(function* (
  environment: NodeJS.ProcessEnv,
  reference: string,
) {
  const args = ["secret", "get", reference, "--output", "json", "--color", "no"];
  const spawnCommand = yield* resolveSpawnCommand(BITWARDEN_BINARY, args, { env: environment });
  const result = yield* spawnAndCollect(
    BITWARDEN_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      shell: spawnCommand.shell,
      env: environment,
      extendEnv: false,
    }),
  );
  // `bws` exits 0 with no output when the token has no organization. Its output stays out of the
  // log, and so does a decode error, which would quote the secret.
  const secret = result.code === 0 ? decodeSecretOutput(result.stdout) : Option.none();
  if (Option.isNone(secret) || secret.value.id.toLowerCase() !== reference.toLowerCase()) {
    yield* Effect.logWarning("Could not read secret from Bitwarden", { exitCode: result.code });
    return undefined;
  }
  return secret.value.value.trim().length > 0 ? secret.value.value : undefined;
});

const readAll = Effect.fn("BitwardenDriver.readAll")(function* (
  credentials: BitwardenCredentials,
  references: ReadonlyArray<string>,
  values: Array<string | undefined>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const host = yield* HostProcess.Environment;
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(host).filter(([name]) => FORWARDED_VARIABLES.has(name.toUpperCase())),
    ),
    // An empty config: a server address in the user's `~/.config/bws/config`, which agents can
    // write, would otherwise receive the token.
    BWS_CONFIG_FILE: yield* fileSystem.makeTempFileScoped({ prefix: "p0code-bws-" }),
    ...(credentials.serverUrl === undefined ? {} : { BWS_SERVER_URL: credentials.serverUrl }),
    BWS_ACCESS_TOKEN: Redacted.value(credentials.accessToken),
  };
  // One at a time: every read is a session, and Bitwarden rate limits those per address.
  yield* Effect.forEach(
    references,
    (reference, index) =>
      readOne(environment, reference).pipe(
        Effect.map((value) => {
          values[index] = value;
        }),
      ),
    { discard: true },
  );
}, Effect.scoped);

/** `credentials` runs on every read, so a replaced token is picked up without a restart. */
export const makeDriver = (credentials: Effect.Effect<Option.Option<BitwardenCredentials>>) =>
  defineSecretProviderDriver({
    kind: definition.kind,
    definition,
    read: Effect.fn("BitwardenDriver.read")(function* (_config, references) {
      const values: Array<string | undefined> = references.map(() => undefined);
      const outcome = yield* Effect.gen(function* () {
        const signIn = yield* credentials;
        if (Option.isNone(signIn)) {
          yield* Effect.logWarning("No Bitwarden access token on this server");
          return;
        }
        yield* readAll(signIn.value, references, values);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not run the Bitwarden CLI", { error: error._tag }),
        ),
        Effect.timeoutOption(READ_TIMEOUT),
      );
      if (Option.isNone(outcome)) {
        yield* Effect.logWarning("Bitwarden did not answer in time", {
          references: references.length,
        });
      }
      return values;
    }),
  });
