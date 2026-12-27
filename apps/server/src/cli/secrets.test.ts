import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  credentialNamespace,
  keychainSecrets,
  memoryKeychainStore,
} from "@t3tools/shared/credentialKeychain";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };
import { type KeychainLoader, makeSecretsCommand } from "./secrets.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const runSecrets = (
  args: ReadonlyArray<string>,
  loadKeychain: KeychainLoader,
  env: Record<string, string>,
  typed = "",
) =>
  Command.runWith(makeSecretsCommand(loadKeychain), { version: packageJson.version })(args).pipe(
    Effect.updateService(Terminal.Terminal, (terminal) => ({
      ...terminal,
      readLine: Effect.succeed(typed),
    })),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        TestConsole.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const runMigrate = (loadKeychain: KeychainLoader, env: Record<string, string> = {}) =>
  runSecrets(["migrate-keychain"], loadKeychain, env);

describe("p0 secrets migrate-keychain", () => {
  it.effect("moves every secret out of the old service and reports the count", () =>
    Effect.gen(function* () {
      const legacy = memoryKeychainStore();
      yield* Effect.promise(() =>
        keychainSecrets(legacy, "ns").set("server-signing-key", encode("signing")),
      );
      const store = memoryKeychainStore({ legacy });

      yield* runMigrate(() => store, { P0CODE_SECRET_BACKEND: "keychain" });

      assert.deepEqual([...store.entries.keys()], ["ns:server-signing-key"]);
      assert.deepEqual([...legacy.entries.keys()], []);
      const lines = (yield* TestConsole.logLines).map(String);
      assert.isTrue(lines.some((line) => line.includes("Moved 1 secret")));
    }),
  );

  it.effect("refuses to run when this home keeps credentials in files", () =>
    Effect.gen(function* () {
      const store = memoryKeychainStore();

      const error = yield* runMigrate(() => store, { P0CODE_SECRET_BACKEND: "file" }).pipe(
        Effect.flip,
      );

      assert.instanceOf(error, CliError.UserError);
      assert.include(error.message, "nothing to move");
    }),
  );

  it.effect("refuses to run unless the keychain backend is opted into", () =>
    Effect.gen(function* () {
      const store = memoryKeychainStore();

      const error = yield* runMigrate(() => store).pipe(Effect.flip);

      assert.instanceOf(error, CliError.UserError);
      assert.include(error.message, "P0CODE_SECRET_BACKEND=keychain");
    }),
  );
});

describe("p0 secrets bitwarden", () => {
  const token = "0.48c78342-1635-48a6-accd-afbe01336365.fakesecret:ZmFrZWtleQ==";

  it.effect("saves the token piped to it in the keychain, then removes it", () =>
    Effect.gen(function* () {
      const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const store = memoryKeychainStore();
      const env = { P0CODE_SECRET_BACKEND: "keychain" };

      yield* runSecrets(
        ["bitwarden", "set", "--token-stdin", "--base-dir", home],
        () => store,
        env,
        `${token}\n`,
      );

      const [[account, value] = []] = [...store.entries];
      assert.match(account ?? "", /:bitwarden-access-token$/);
      assert.strictEqual(value, `b:${Buffer.from(token).toString("base64")}`);
      assert.notInclude((yield* TestConsole.logLines).map(String).join(), "fakesecret");

      yield* runSecrets(["bitwarden", "remove", "--base-dir", home], () => store, env);
      assert.strictEqual(store.entries.size, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("saves nothing in a home that keeps credentials as files", () =>
    Effect.gen(function* () {
      const store = memoryKeychainStore();
      const error = yield* runSecrets(
        ["bitwarden", "set", "--token-stdin"],
        () => store,
        {},
        token,
      ).pipe(Effect.flip);
      assert.include(error.message, "P0CODE_BWS_ACCESS_TOKEN");
      assert.strictEqual(store.entries.size, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.effect("binds a host port grant to a linked account without writing it to the console", () =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const store = memoryKeychainStore();
    const env = { P0CODE_SECRET_BACKEND: "keychain" };
    const grant = "p0sg_" + "a".repeat(64);
    const flags = ["--account", "deploy1", "--base-dir", home];
    const set = ["port-grant", "set", "--token-stdin", ...flags];
    const missing = yield* runSecrets(set, () => store, env, grant).pipe(Effect.flip);
    assert.include(missing.message, "linked HTTPS");
    const secrets = keychainSecrets(
      store,
      yield* Effect.promise(() => credentialNamespace(home + "/userdata/secrets")),
    );
    const connection = JSON.stringify({ url: "https://deploy.example.com", token: "p0s_example" });
    yield* Effect.promise(() =>
      secrets.set("deploy-builtin:p0server:deploy1:connection", encode(connection)),
    );
    const malformed = yield* runSecrets(set, () => store, env, "invalid").pipe(Effect.flip);
    assert.include(malformed.message, "Expected a p0server");
    yield* runSecrets(set, () => store, env, grant + "\n");
    const read = () => Effect.promise(() => secrets.get("p0server-port-grant:deploy1"));
    assert.match(new TextDecoder().decode(yield* read()), /^[0-9a-f]{64}:p0sg_a{64}$/);
    assert.notInclude((yield* TestConsole.logLines).map(String).join(), grant);
    yield* runSecrets(["port-grant", "remove", ...flags], () => store, env);
    assert.isUndefined(yield* read());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
