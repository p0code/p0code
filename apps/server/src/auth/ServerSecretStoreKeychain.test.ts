import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  localSecretReference,
  SecretProviderId,
  LocalSecretInput,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { manageLocalSecrets, withLocalSecrets } from "../secrets/LocalSecrets.ts";
import { assert, it } from "@effect/vitest";
import {
  boundedKeychainStore,
  createKeychainGate,
  credentialNamespace,
  KEYCHAIN_MARKER_FILE,
  keychainSecrets,
  type KeychainStore,
  memoryKeychainStore,
} from "@t3tools/shared/credentialKeychain";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const decodeLocalSecretInput = Schema.decodeEffect(LocalSecretInput);
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** A fake keychain that records every call, so a test can prove nothing touched it. */
const countingKeychain = (store: KeychainStore) => {
  const calls = { get: 0, set: 0, delete: 0, accounts: 0 };
  return {
    calls,
    store: {
      ...store,
      get: (account) => {
        calls.get += 1;
        return store.get(account);
      },
      set: (account, value) => {
        calls.set += 1;
        return store.set(account, value);
      },
      delete: (account) => {
        calls.delete += 1;
        return store.delete(account);
      },
      accounts: () => {
        calls.accounts += 1;
        return store.accounts();
      },
    } satisfies KeychainStore,
  };
};

/** Builds the store over a fresh home, after `prepare` has seeded its secrets folder. */
const withStore = <A, E, E2 = never>(
  keychain: KeychainStore | "unavailable",
  use: (
    store: ServerSecretStore.ServerSecretStore["Service"],
    secretsDir: string,
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: {
    readonly env?: Record<string, string>;
    readonly prepare?: (
      secretsDir: string,
    ) => Effect.Effect<void, E2, FileSystem.FileSystem | Path.Path>;
  } = {},
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
    if (options.prepare) yield* Effect.orDie(options.prepare(config.secretsDir));
    const store = yield* ServerSecretStore.makeWith(() => {
      if (keychain === "unavailable") throw new Error("no keychain here");
      return keychain;
    });
    return yield* use(store, config.secretsDir);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-keychain-test-" }),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            // These tests exercise the keychain, which now needs an explicit opt-in.
            env: options.env ?? { P0CODE_SECRET_BACKEND: "keychain" },
          }),
        ),
      ),
    ),
  );

const files = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readDirectory(directory));

const writeSecretFile = (directory: string, name: string, value: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.writeFileString(path.join(directory, name), value);
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "ServerSecretStore keychain",
  (it) => {
    it.effect("keeps credentials in the keychain and replay markers as files", () => {
      const keychain = memoryKeychainStore();
      return withStore(keychain, (store, secretsDir) =>
        Effect.gen(function* () {
          assert.deepEqual(store.storage, { backend: "keychain", label: "Test keychain" });
          yield* store.set("server-signing-key", encode("signing"));
          yield* store.set("an-unknown-future-credential", encode("unknown"));
          yield* store.create("dpop-proof-abc", encode("marker"));

          assert.equal(
            decode(Option.getOrThrow(yield* store.get("server-signing-key"))),
            "signing",
          );
          const names = yield* files(secretsDir);
          assert.include(names, "dpop-proof-abc.bin");
          assert.include(names, KEYCHAIN_MARKER_FILE);
          assert.notInclude(names, "server-signing-key.bin");
          assert.notInclude(names, "an-unknown-future-credential.bin");
          const accounts = [...keychain.entries.keys()];
          assert.isTrue(accounts.some((account) => account.endsWith(":server-signing-key")));
          assert.isFalse(accounts.some((account) => account.includes("dpop-proof")));

          yield* store.remove("server-signing-key");
          assert.isTrue(Option.isNone(yield* store.get("server-signing-key")));
        }),
      );
    });

    it.effect("create fails on an existing credential and racing creators agree", () =>
      withStore(memoryKeychainStore(), (store) =>
        Effect.gen(function* () {
          yield* store.create("secret-request-0", encode("first"));
          const error = yield* Effect.flip(store.create("secret-request-0", encode("second")));
          assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(error));
          assert.equal(decode(Option.getOrThrow(yield* store.get("secret-request-0"))), "first");

          const results = yield* Effect.all(
            Array.from({ length: 8 }, () => store.getOrCreateRandom("mcp-oauth-signing-key", 32)),
            { concurrency: "unbounded" },
          );
          const stored = Array.from(Option.getOrThrow(yield* store.get("mcp-oauth-signing-key")));
          for (const result of results) assert.deepEqual(Array.from(result), stored);
        }),
      ),
    );

    it.effect("lists names from both the keychain and files", () =>
      withStore(memoryKeychainStore(), (store) =>
        Effect.gen(function* () {
          yield* store.set("secret-request-a", encode("a"));
          yield* store.create("dpop-proof-b", encode("b"));
          yield* store.set("other", encode("c"));
          assert.deepEqual([...(yield* store.list!("secret-request-"))], ["secret-request-a"]);
          assert.deepEqual([...(yield* store.list!("dpop-proof-"))], ["dpop-proof-b"]);
        }),
      ),
    );

    it.effect("stores values larger than one Windows credential across chunks", () => {
      const keychain = memoryKeychainStore();
      const large = Uint8Array.from({ length: 6000 }, (_, index) => index % 251);
      return withStore(keychain, (store) =>
        Effect.gen(function* () {
          yield* store.set("provider-auth-large", large);
          assert.isAbove(keychain.entries.size, 2);
          for (const value of keychain.entries.values()) assert.isAtMost(value.length, 1000);
          assert.deepEqual(
            Array.from(Option.getOrThrow(yield* store.get("provider-auth-large"))),
            Array.from(large),
          );
          yield* store.set("provider-auth-large", encode("small"));
          // Only the new head remains; the old chunks are gone.
          assert.equal(
            [...keychain.entries.keys()].filter((account) =>
              account.includes("provider-auth-large"),
            ).length,
            1,
          );
        }),
      );
    });

    it.effect("moves credential files into the keychain on first start", () => {
      const keychain = memoryKeychainStore();
      return withStore(
        keychain,
        (store, secretsDir) =>
          Effect.gen(function* () {
            assert.equal(decode(Option.getOrThrow(yield* store.get("server-signing-key"))), "old");
            assert.equal(decode(Option.getOrThrow(yield* store.get("peer-link-1"))), "peer");
            const names = yield* files(secretsDir);
            assert.deepEqual(names.toSorted(), [
              "cloud-mint-jti-1.bin",
              "dpop-proof-1.bin",
              KEYCHAIN_MARKER_FILE,
              "keychain-namespace",
            ]);
          }),
        {
          prepare: (secretsDir) =>
            Effect.gen(function* () {
              yield* writeSecretFile(secretsDir, "server-signing-key.bin", "old");
              yield* writeSecretFile(secretsDir, "peer-link-1.bin", "peer");
              yield* writeSecretFile(secretsDir, "peer-link-1.bin.1234-abcd.tmp", "partial");
              yield* writeSecretFile(secretsDir, "dpop-proof-1.bin", "marker");
              yield* writeSecretFile(secretsDir, "cloud-mint-jti-1.bin", "marker");
            }),
        },
      );
    });

    it.effect("never reads the old keychain service at startup", () => {
      const legacy = memoryKeychainStore();
      const reads = { get: 0, accounts: 0 };
      const countedLegacy: KeychainStore = {
        ...legacy,
        get: async (account) => {
          reads.get += 1;
          return legacy.get(account);
        },
        accounts: async () => {
          reads.accounts += 1;
          return legacy.accounts();
        },
      };
      const keychain = memoryKeychainStore({ legacy: countedLegacy });
      return withStore(
        keychain,
        (store) =>
          Effect.gen(function* () {
            assert.isTrue(Option.isNone(yield* store.get("server-signing-key")));
            assert.equal(reads.get, 0);
            assert.equal(reads.accounts, 0);
            assert.equal(legacy.entries.size, 1);
            assert.isFalse(
              [...keychain.entries.keys()].some((account) =>
                account.endsWith(":server-signing-key"),
              ),
            );
          }),
        {
          prepare: (secretsDir) =>
            Effect.promise(async () => {
              const namespace = await credentialNamespace(secretsDir);
              await keychainSecrets(legacy, namespace).set("server-signing-key", encode("old-key"));
            }),
        },
      );
    });

    it.effect("moves the old service only when the import is asked for", () => {
      const legacy = memoryKeychainStore();
      const keychain = memoryKeychainStore({ legacy });
      return withStore(
        keychain,
        (store) =>
          Effect.gen(function* () {
            assert.isDefined(store.importLegacyKeychain);
            const report = yield* store.importLegacyKeychain!();
            assert.equal(report.moved.length, 1);
            assert.deepEqual(report.alreadyPresent, []);
            assert.deepEqual(report.failed, []);
            assert.deepEqual(report.leftBehind, []);
            assert.equal(
              decode(Option.getOrThrow(yield* store.get("server-signing-key"))),
              "old-key",
            );
            assert.equal(legacy.entries.size, 0);
          }),
        {
          prepare: (secretsDir) =>
            Effect.promise(async () => {
              const namespace = await credentialNamespace(secretsDir);
              await keychainSecrets(legacy, namespace).set("server-signing-key", encode("old-key"));
            }),
        },
      );
    });

    it.effect("finishes a move interrupted between the keychain write and the file delete", () => {
      const keychain = memoryKeychainStore();
      return withStore(
        keychain,
        (store, secretsDir) =>
          Effect.gen(function* () {
            assert.equal(
              decode(Option.getOrThrow(yield* store.get("guest-share-signing-key"))),
              "g",
            );
            // A conflict keeps both versions so the rotated file can be recovered.
            assert.equal(decode(Option.getOrThrow(yield* store.get("server-signing-key"))), "new");
            assert.deepEqual((yield* files(secretsDir)).toSorted(), [
              KEYCHAIN_MARKER_FILE,
              "keychain-namespace",
              "server-signing-key.bin",
            ]);
            const fs = yield* FileSystem.FileSystem;
            assert.equal(yield* fs.readFileString(`${secretsDir}/server-signing-key.bin`), "stale");
          }),
        {
          prepare: (secretsDir) =>
            Effect.gen(function* () {
              const secrets = keychainSecrets(
                keychain,
                yield* Effect.promise(() => credentialNamespace(secretsDir)),
              );
              yield* Effect.promise(() => secrets.set("guest-share-signing-key", encode("g")));
              yield* Effect.promise(() => secrets.set("server-signing-key", encode("new")));
              yield* writeSecretFile(secretsDir, "guest-share-signing-key.bin", "g");
              yield* writeSecretFile(secretsDir, "server-signing-key.bin", "stale");
            }),
        },
      );
    });

    it.effect("keeps a file that the keychain does not return intact", () => {
      const keychain = memoryKeychainStore();
      const forgetful: KeychainStore = {
        ...keychain,
        set: async (account, value) => {
          await keychain.set(account, account.endsWith(":server-signing-key") ? "b:" : value);
        },
      };
      return withStore(forgetful, () => Effect.void, {
        prepare: (secretsDir) => writeSecretFile(secretsDir, "server-signing-key.bin", "keep me"),
      }).pipe(
        Effect.flip,
        Effect.map((error) => assert.equal(error._tag, "SecretStoreBackendError")),
      );
    });

    it.effect("keeps manually saved local secrets isolated even with file credentials", () => {
      const keychain = memoryKeychainStore();
      return withStore(
        keychain,
        (store, secretsDir) =>
          Effect.gen(function* () {
            const environmentId = EnvironmentId.make("first");
            const other = EnvironmentId.make("other");
            const name = "OPENAI_API_KEY";
            const reference = localSecretReference(environmentId, name);
            const settings = Effect.succeed(DEFAULT_SERVER_SETTINGS);
            const manage = (input: LocalSecretInput) =>
              manageLocalSecrets(store, environmentId, input, settings, () => Effect.void);
            const resolver = withLocalSecrets(
              {
                read: (references) => {
                  assert.deepEqual(
                    references.map((value) => value.reference),
                    ["external"],
                  );
                  return Effect.succeed(["external result"]);
                },
                label: Effect.succeed,
                invalidate: () => Effect.void,
              },
              store,
              environmentId,
            );
            const request = yield* decodeLocalSecretInput({
              environmentId,
              action: "add",
              name,
              secret: "  example token  ",
            });
            assert.notInclude(JSON.stringify(request), "example token");
            assert.deepEqual(yield* manage(request), [name]);
            assert.deepEqual(yield* manage({ environmentId, action: "list" }), [name]);
            assert.equal((yield* manage(request).pipe(Effect.flip)).reason, "key_exists");
            assert.equal(
              (yield* manage({ environmentId: other, action: "remove", name }).pipe(Effect.flip))
                .reason,
              "key_not_granted",
            );
            assert.deepEqual(
              yield* resolver.read([
                localSecretReference(other, name),
                reference,
                { provider: SecretProviderId.make("work"), reference: "external" },
                localSecretReference(environmentId, "../OTHER"),
              ]),
              [undefined, "  example token  ", "external result", undefined],
            );
            yield* manage({
              environmentId,
              action: "replace",
              name,
              secret: Redacted.make("replacement"),
            });
            assert.deepEqual(yield* resolver.read([reference]), ["replacement"]);
            const used = {
              ...DEFAULT_SERVER_SETTINGS,
              cloudSpeechCredentials: {
                ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
                openai: reference,
              },
            };
            const remove = { environmentId, action: "remove", name } as const;
            assert.equal(
              (yield* manageLocalSecrets(
                store,
                environmentId,
                remove,
                Effect.succeed(used),
                () => Effect.void,
              ).pipe(Effect.flip)).reason,
              "local_secret_in_use",
            );
            assert.equal(store.storage?.backend, "file");
            assert.deepEqual(yield* files(secretsDir), ["keychain-namespace"]);
            assert.deepEqual(yield* manage(remove), []);
            assert.deepEqual(yield* resolver.read([reference]), [undefined]);
            assert.equal(keychain.entries.size, 0);
          }),
        { env: {} },
      );
    });

    it.effect("never falls back to a file when the local keychain cannot open", () =>
      withStore(
        "unavailable",
        (store, secretsDir) =>
          Effect.gen(function* () {
            const environmentId = EnvironmentId.make("test");
            const error = yield* manageLocalSecrets(
              store,
              environmentId,
              {
                environmentId,
                action: "add",
                name: "API_KEY",
                secret: Redacted.make("fake-value"),
              },
              Effect.succeed(DEFAULT_SERVER_SETTINGS),
              () => Effect.void,
            ).pipe(Effect.flip);
            assert.equal(error.reason, "local_keychain_unavailable");
            assert.isFalse((yield* files(secretsDir)).some((file) => file.endsWith(".bin")));
            assert.notInclude(JSON.stringify(error), "fake-value");
          }),
        { env: {} },
      ),
    );

    it.effect("uses owner-only files in an owner-only directory by default", () => {
      const keychain = countingKeychain(memoryKeychainStore());
      return withStore(
        keychain.store,
        (store, secretsDir) =>
          Effect.gen(function* () {
            assert.deepEqual(store.storage, { backend: "file", label: "files" });
            yield* store.set("server-signing-key", encode("signing"));
            assert.equal(
              decode(Option.getOrThrow(yield* store.get("server-signing-key"))),
              "signing",
            );
            assert.deepEqual([...(yield* store.list!("server-"))], ["server-signing-key"]);

            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            assert.equal(
              (yield* fileSystem.stat(path.join(secretsDir, "server-signing-key.bin"))).mode &
                0o777,
              0o600,
            );
            assert.equal((yield* fileSystem.stat(secretsDir)).mode & 0o777, 0o700);
            assert.deepEqual(keychain.calls, { get: 0, set: 0, delete: 0, accounts: 0 });
          }),
        { env: {} },
      );
    });

    it.effect("treats a missing file as signed out without reading the keychain", () => {
      const backing = memoryKeychainStore();
      const keychain = countingKeychain(backing);
      return withStore(
        keychain.store,
        (store) =>
          Effect.gen(function* () {
            assert.isTrue(Option.isNone(yield* store.get("server-signing-key")));
            assert.deepEqual(keychain.calls, { get: 0, set: 0, delete: 0, accounts: 0 });
          }),
        {
          env: {},
          prepare: (secretsDir) =>
            Effect.promise(async () => {
              const namespace = await credentialNamespace(secretsDir);
              await keychainSecrets(backing, namespace).set("server-signing-key", encode("old"));
            }),
        },
      );
    });

    it.effect("uses files by default even when no keychain is available", () =>
      withStore(
        "unavailable",
        (store, secretsDir) =>
          Effect.gen(function* () {
            assert.deepEqual(store.storage, { backend: "file", label: "files" });
            yield* store.set("server-signing-key", encode("file"));
            assert.include(yield* files(secretsDir), "server-signing-key.bin");
          }),
        { env: {} },
      ),
    );

    it.effect("ignores a keychain marker when using files", () =>
      withStore(
        "unavailable",
        (store) =>
          Effect.gen(function* () {
            assert.equal(store.storage?.backend, "file");
            assert.isTrue(Option.isNone(yield* store.get("server-signing-key")));
          }),
        {
          env: {},
          prepare: (secretsDir) =>
            writeSecretFile(secretsDir, KEYCHAIN_MARKER_FILE, "macOS Keychain"),
        },
      ),
    );

    /** Bounded like the OS keychain, answering nothing for the accounts `hangs` picks. */
    const unanswering = (backing: KeychainStore, hangs: () => (account: string) => boolean) =>
      boundedKeychainStore(
        {
          ...backing,
          get: (account) =>
            hangs()(account) ? new Promise<string>(() => {}) : backing.get(account),
        },
        createKeychainGate(20),
      );

    it.effect("fails startup on an unanswered keychain and leaves the files alone", () =>
      Effect.gen(function* () {
        const backing = memoryKeychainStore();
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
        yield* writeSecretFile(config.secretsDir, "server-signing-key.bin", "old");
        const keychain = unanswering(backing, () => () => true);

        const error = yield* ServerSecretStore.makeWith(() => keychain).pipe(Effect.flip);

        assert.equal(error._tag, "SecretStoreBackendError");
        assert.include(error.message, "did not answer");
        assert.deepEqual(yield* files(config.secretsDir), [
          "keychain-namespace",
          "server-signing-key.bin",
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-keychain-test-" }),
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { P0CODE_SECRET_BACKEND: "keychain" } }),
            ),
          ),
        ),
      ),
    );

    it.effect("never mints over a key whose read went unanswered", () => {
      const backing = memoryKeychainStore();
      let hangs = (_account: string) => false;
      return withStore(
        unanswering(backing, () => hangs),
        (store) =>
          Effect.gen(function* () {
            yield* store.set("server-signing-key", encode("signing"));
            const before = [...backing.entries];
            hangs = (account) => account.endsWith(":server-signing-key");

            const error = yield* Effect.flip(store.getOrCreateRandom("server-signing-key", 32));

            assert.include(error.message, "did not answer");
            assert.deepEqual([...backing.entries], before);
          }),
      );
    });

    it.effect("honors P0CODE_SECRET_BACKEND", () => {
      const keychain = memoryKeychainStore();
      return Effect.gen(function* () {
        yield* withStore(
          keychain,
          (store, secretsDir) =>
            Effect.gen(function* () {
              assert.equal(store.storage?.backend, "file");
              yield* store.set("server-signing-key", encode("file"));
              assert.include(yield* files(secretsDir), "server-signing-key.bin");
              assert.equal(keychain.entries.size, 0);
            }),
          { env: { P0CODE_SECRET_BACKEND: "file" } },
        );
        const required = yield* withStore("unavailable", () => Effect.void, {
          env: { P0CODE_SECRET_BACKEND: "keychain" },
        }).pipe(Effect.flip);
        assert.equal(required._tag, "SecretStoreBackendError");
        const invalid = yield* withStore(keychain, () => Effect.void, {
          env: { P0CODE_SECRET_BACKEND: "vault" },
        }).pipe(Effect.flip);
        assert.equal(invalid._tag, "SecretStoreBackendError");
      });
    });

    it.effect("the default layer never opens the OS keychain under test", () =>
      Effect.gen(function* () {
        const store = yield* ServerSecretStore.ServerSecretStore;
        assert.equal(store.storage?.backend, "file");
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-keychain-test-" }),
            ),
          ),
        ),
      ),
    );

    it.effect("keeps homes apart in one keychain", () => {
      const keychain = memoryKeychainStore();
      return Effect.gen(function* () {
        yield* withStore(keychain, (store) => store.set("server-signing-key", encode("one")));
        yield* withStore(keychain, (store) =>
          Effect.map(store.get("server-signing-key"), (value) =>
            assert.isTrue(Option.isNone(value)),
          ),
        );
      });
    });
  },
);
