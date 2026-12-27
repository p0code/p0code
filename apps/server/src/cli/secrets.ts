// @effect-diagnostics nodeBuiltinImport:off -- The keychain binding is a native module loaded on demand.
import * as NodeModule from "node:module";
import * as NodeProcess from "node:process";

import {
  credentialNamespace,
  type KeychainStore,
  keychainSecrets,
  keyringStore,
  migrateKeychainService,
} from "@t3tools/shared/credentialKeychain";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Terminal from "effect/Terminal";
import * as CliError from "effect/cli/CliError";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import {
  portConnection,
  isPortGrant,
  p0serverConnectionSecret,
  portGrantSecret,
} from "../deploy/p0server/portGrant.ts";
import { BITWARDEN_ACCESS_TOKEN_SECRET } from "../secrets/bitwardenCredentials.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const requireExternal = NodeModule.createRequire(import.meta.url);

/** Loads the OS keychain; tests pass a fake so they never touch the user's. */
export type KeychainLoader = (platform: NodeJS.Platform) => KeychainStore;

const loadSystemKeychain: KeychainLoader = (platform) => {
  const keyring: typeof import("@napi-rs/keyring") = requireExternal("@napi-rs/keyring");
  return keyringStore(keyring, platform);
};

const secretBackend = Config.String("P0CODE_SECRET_BACKEND").pipe(
  Config.orElse(() => Config.String("HHHCODE_SECRET_BACKEND")),
  Config.map((value) => value.trim().toLowerCase() || "file"),
  Config.withDefault("file"),
);

const runMigrateKeychain = Effect.fn("cli.secrets.migrateKeychain")(function* (
  loadKeychain: KeychainLoader,
) {
  const backend = yield* secretBackend;
  if (backend !== "auto" && backend !== "keychain" && backend !== "file") {
    return yield* new CliError.UserError({
      cause: `P0CODE_SECRET_BACKEND=${backend}`,
      userMessage: `P0CODE_SECRET_BACKEND must be "keychain" or "file", got "${backend}".`,
    });
  }
  if (backend !== "keychain") {
    return yield* new CliError.UserError({
      cause: `P0CODE_SECRET_BACKEND=${backend}`,
      userMessage:
        "This home keeps credentials as files, not in the OS keychain, so there is nothing to move. Set P0CODE_SECRET_BACKEND=keychain to manage the old keychain service instead.",
    });
  }

  const platform = yield* HostProcess.Platform;
  const report = yield* Effect.tryPromise({
    try: () => migrateKeychainService(loadKeychain(platform)),
    catch: (cause) =>
      new CliError.UserError({
        cause,
        userMessage:
          "Could not open the OS keychain. Unlock it (or start the Secret Service on Linux) and run `p0 secrets migrate-keychain` again.",
      }),
  });

  yield* Console.log(
    `Moved ${report.moved.length} secret(s) from the old keychain service to p0code.`,
  );
  if (report.alreadyPresent.length > 0) {
    yield* Console.log(
      `Removed ${report.alreadyPresent.length} old copy/copies of secrets already stored under p0code.`,
    );
  }
  if (report.leftBehind.length > 0) {
    yield* Console.warn(
      `${report.leftBehind.length} old copy/copies could not be deleted; the secrets are safe under p0code and can be removed from the old service in the OS keychain.`,
    );
  }
  if (report.failed.length > 0) {
    return yield* new CliError.UserError({
      cause: report,
      userMessage: `${report.failed.length} secret(s) could not be moved and are still readable from the old keychain service. Unlock the keychain and run \`p0 secrets migrate-keychain\` again.`,
    });
  }
});

// `bws` reads `0.<token id>.<client secret>:<encryption key>`.
const BITWARDEN_ACCESS_TOKEN = /^0\.[0-9a-f-]{36}\.[^\s:]+:[^\s:]+$/i;

const requireKeychain = Effect.gen(function* () {
  if ((yield* secretBackend) !== "keychain") {
    return yield* new CliError.UserError({
      cause: "P0CODE_SECRET_BACKEND is not keychain",
      userMessage:
        "This home keeps credentials as files, and p0code does not save a Bitwarden access token in one. Set P0CODE_BWS_ACCESS_TOKEN in the server's environment, or P0CODE_SECRET_BACKEND=keychain for both the server and this command.",
    });
  }
});

const withKeychain = Effect.fn("cli.secrets.withKeychain")(function* <A>(
  loadKeychain: KeychainLoader,
  flags: CliAuthLocationFlags,
  use: (secrets: ReturnType<typeof keychainSecrets>) => Promise<A>,
) {
  const { secretsDir } = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: async () =>
      use(keychainSecrets(loadKeychain(platform), await credentialNamespace(secretsDir))),
    catch: (cause) =>
      new CliError.UserError({
        cause,
        userMessage: "Could not use the OS keychain. Unlock it and run the command again.",
      }),
  });
});

const readBitwardenToken = Effect.fn("cli.secrets.readBitwardenToken")(function* (
  tokenStdin: boolean,
) {
  if (!tokenStdin && !NodeProcess.stdin.isTTY) {
    return yield* new CliError.UserError({
      cause: "no terminal",
      userMessage: "Pipe the access token in with --token-stdin.",
    });
  }
  const token = (
    tokenStdin
      ? yield* (yield* Terminal.Terminal).readLine
      : Redacted.value(yield* Prompt.run(Prompt.Password({ message: "Bitwarden access token" })))
  ).trim();
  if (!BITWARDEN_ACCESS_TOKEN.test(token)) {
    return yield* new CliError.UserError({
      cause: "malformed access token",
      userMessage: "That is not a Bitwarden Secrets Manager machine account access token.",
    });
  }
  return token;
});

const makeBitwardenCommand = (loadKeychain: KeychainLoader) =>
  Command.make("bitwarden").pipe(
    Command.withDescription("Keep the Bitwarden Secrets Manager access token in the OS keychain."),
    Command.withSubcommands([
      Command.make("set", {
        ...projectLocationFlags,
        tokenStdin: Flag.Boolean("token-stdin").pipe(
          Flag.withDescription("Read the access token from stdin instead of asking for it."),
        ),
      }).pipe(
        Command.withDescription("Save or replace the access token."),
        Command.withHandler(
          Effect.fn("cli.secrets.bitwarden.set")(function* (flags) {
            yield* requireKeychain;
            const token = yield* readBitwardenToken(flags.tokenStdin);
            yield* withKeychain(loadKeychain, flags, (secrets) =>
              secrets.set(BITWARDEN_ACCESS_TOKEN_SECRET, new TextEncoder().encode(token)),
            );
            yield* Console.log("Saved the Bitwarden access token in the OS keychain.");
          }),
        ),
      ),
      Command.make("remove", projectLocationFlags).pipe(
        Command.withDescription("Delete the access token."),
        Command.withHandler(
          Effect.fn("cli.secrets.bitwarden.remove")(function* (flags) {
            yield* requireKeychain;
            yield* withKeychain(loadKeychain, flags, (secrets) =>
              secrets.remove(BITWARDEN_ACCESS_TOKEN_SECRET),
            );
            yield* Console.log("Removed the Bitwarden access token from the OS keychain.");
          }),
        ),
      ),
    ]),
  );

const portGrantFlags = {
  ...projectLocationFlags,
  account: Flag.String("account").pipe(
    Flag.withSchema(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/))),
    Flag.withDescription("The p0server account ID from deploy_status."),
  ),
};

const makePortGrantCommand = (loadKeychain: KeychainLoader) =>
  Command.make("port-grant").pipe(
    Command.withDescription(
      "Manage automatic public TCP port changes for one p0server deploy account.",
    ),
    Command.withSubcommands([
      Command.make("set", {
        ...portGrantFlags,
        tokenStdin: Flag.Boolean("token-stdin").pipe(
          Flag.withDescription("Read the port grant from stdin."),
        ),
      }).pipe(
        Command.withDescription(
          "Allow eligible local Full access threads to change ports without review.",
        ),
        Command.withHandler(
          Effect.fn("cli.secrets.port-grant.set")(function* (flags) {
            if ((yield* secretBackend) !== "keychain")
              return yield* new CliError.UserError({
                cause: "keychain required",
                userMessage:
                  "The p0code host and this command must both use P0CODE_SECRET_BACKEND=keychain for automatic port changes.",
              });
            const stored = yield* withKeychain(loadKeychain, flags, (s) =>
              s.get(p0serverConnectionSecret(flags.account)),
            );
            const connection = portConnection(stored);
            if (!stored || !connection) {
              return yield* new CliError.UserError({
                cause: "missing HTTPS account",
                userMessage: "Choose a linked HTTPS p0server account on this machine.",
              });
            }
            if (!flags.tokenStdin && !NodeProcess.stdin.isTTY)
              return yield* new CliError.UserError({
                cause: "no terminal",
                userMessage: "Pipe the port grant in with --token-stdin.",
              });
            const grant = (
              flags.tokenStdin
                ? yield* (yield* Terminal.Terminal).readLine
                : Redacted.value(
                    yield* Prompt.run(
                      Prompt.Password({ message: "Port grant for " + connection.url }),
                    ),
                  )
            ).trim();
            if (!isPortGrant(grant))
              return yield* new CliError.UserError({
                cause: "malformed grant",
                userMessage: "Expected a p0server port grant.",
              });
            const binding = yield* (yield* Digest.Digest).digestHex(Digest.sha256, stored).pipe(
              Effect.mapError(
                () =>
                  new CliError.UserError({
                    cause: "fingerprint failed",
                    userMessage: "Could not bind the grant to this account.",
                  }),
              ),
            );
            yield* withKeychain(loadKeychain, flags, (s) =>
              s.set(
                portGrantSecret(flags.account),
                new TextEncoder().encode(binding + ":" + grant),
              ),
            );
            yield* Console.log(
              "Saved the grant. Eligible local Full access threads can change public TCP ports without review.",
            );
          }),
        ),
      ),
      Command.make("remove", portGrantFlags).pipe(
        Command.withDescription("Remove this machine’s port grant and require review again."),
        Command.withHandler(
          Effect.fn("cli.secrets.port-grant.remove")(function* (flags) {
            yield* withKeychain(loadKeychain, flags, (s) =>
              s.remove(portGrantSecret(flags.account)),
            );
            yield* Console.log("Removed this machine’s port grant.");
          }),
        ),
      ),
    ]),
  );

export const makeSecretsCommand = (loadKeychain: KeychainLoader = loadSystemKeychain) =>
  Command.make("secrets").pipe(
    Command.withDescription("Inspect and repair the credentials p0code stores."),
    Command.withSubcommands([
      Command.make("migrate-keychain").pipe(
        Command.withDescription(
          "Move credentials stored under the old keychain service name to p0code, then delete the old copies.",
        ),
        Command.withHandler(() => runMigrateKeychain(loadKeychain)),
      ),
      makeBitwardenCommand(loadKeychain),
      makePortGrantCommand(loadKeychain),
    ]),
  );

export const secretsCommand = makeSecretsCommand();
