import type { DesktopConnectionCatalogReadResult } from "@t3tools/contracts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument as RuntimeConnectionCatalogDocument,
  type ConnectionCatalogDocument as RuntimeConnectionCatalogDocumentType,
} from "@t3tools/client-runtime/platform";
import type { PersistedSavedEnvironmentRecord } from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const EncryptedConnectionCatalogDocument = Schema.Struct({
  version: Schema.Literal(1),
  encryptedCatalog: Schema.String,
});
type EncryptedConnectionCatalogDocument = typeof EncryptedConnectionCatalogDocument.Type;

const EncryptedConnectionCatalogDocumentJson = fromLenientJson(EncryptedConnectionCatalogDocument);
const decodeEncryptedConnectionCatalogDocumentJson = Schema.decodeEffect(
  EncryptedConnectionCatalogDocumentJson,
);
const encodeEncryptedConnectionCatalogDocumentJson = Schema.encodeEffect(
  EncryptedConnectionCatalogDocumentJson,
);
const RuntimeConnectionCatalogDocumentJson = Schema.fromJsonString(
  RuntimeConnectionCatalogDocument,
);
const encodeRuntimeConnectionCatalogDocumentJson = Schema.encodeEffect(
  RuntimeConnectionCatalogDocumentJson,
);
const decodeRuntimeConnectionCatalogDocumentJson = Schema.decodeEffect(
  RuntimeConnectionCatalogDocumentJson,
);

const DesktopConnectionCatalogStoreWriteOperation = Schema.Literals([
  "create-temporary-file-name",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-catalog-file",
  "keep-unreadable-catalog",
]);

const DesktopConnectionCatalogStoreMigrationOperation = Schema.Literals([
  "read-legacy-registry",
  "read-legacy-secret",
  "encode-catalog",
  "persist-catalog",
]);

const DesktopConnectionCatalogStoreProtectionOperation = Schema.Literals([
  "check-encryption-availability",
  "encrypt-catalog",
  "decrypt-catalog",
]);

export class DesktopConnectionCatalogStoreWriteError extends Schema.TaggedError<DesktopConnectionCatalogStoreWriteError>()(
  "DesktopConnectionCatalogStoreWriteError",
  {
    operation: DesktopConnectionCatalogStoreWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop connection catalog write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopConnectionCatalogStoreDecodeError extends Schema.TaggedError<DesktopConnectionCatalogStoreDecodeError>()(
  "DesktopConnectionCatalogStoreDecodeError",
  {
    resource: Schema.Literal("encryptedCatalog"),
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource} for the desktop connection catalog at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreReadError extends Schema.TaggedError<DesktopConnectionCatalogStoreReadError>()(
  "DesktopConnectionCatalogStoreReadError",
  {
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read the desktop connection catalog at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreDocumentDecodeError extends Schema.TaggedError<DesktopConnectionCatalogStoreDocumentDecodeError>()(
  "DesktopConnectionCatalogStoreDocumentDecodeError",
  {
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode the desktop connection catalog document at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreMigrationError extends Schema.TaggedError<DesktopConnectionCatalogStoreMigrationError>()(
  "DesktopConnectionCatalogStoreMigrationError",
  {
    operation: DesktopConnectionCatalogStoreMigrationOperation,
    catalogPath: Schema.String,
    environmentId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const environment =
      this.environmentId === undefined ? "" : ` for environment ${this.environmentId}`;
    return `Legacy desktop saved-environment migration failed during ${this.operation}${environment} into ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreProtectionError extends Schema.TaggedError<DesktopConnectionCatalogStoreProtectionError>()(
  "DesktopConnectionCatalogStoreProtectionError",
  {
    operation: DesktopConnectionCatalogStoreProtectionOperation,
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop connection catalog protection failed during ${this.operation} at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogEncryptionUnavailableError extends Schema.TaggedError<DesktopConnectionCatalogEncryptionUnavailableError>()(
  "DesktopConnectionCatalogEncryptionUnavailableError",
  { catalogPath: Schema.String },
) {
  override get message(): string {
    return "Desktop secure storage is unavailable. Unlock your system keychain and retry secure storage.";
  }
}

export const DesktopConnectionCatalogRecoveryReason = Schema.Literals([
  "decrypt-catalog",
  "decode-catalog",
  "read-catalog",
]);
export type DesktopConnectionCatalogRecoveryReason =
  typeof DesktopConnectionCatalogRecoveryReason.Type;

/** A catalog this build could not read, kept aside while the app starts from an empty one. */
export interface DesktopConnectionCatalogRecovery {
  readonly reason: DesktopConnectionCatalogRecoveryReason;
  readonly catalogPath: string;
  readonly keptPath: string;
}

export class DesktopConnectionCatalogStore extends Context.Service<
  DesktopConnectionCatalogStore,
  {
    readonly get: Effect.Effect<
      Option.Option<string>,
      | DesktopConnectionCatalogEncryptionUnavailableError
      | DesktopConnectionCatalogStoreReadError
      | DesktopConnectionCatalogStoreDocumentDecodeError
      | DesktopConnectionCatalogStoreDecodeError
      | DesktopConnectionCatalogStoreMigrationError
      | DesktopConnectionCatalogStoreProtectionError
      | DesktopConnectionCatalogStoreWriteError
    >;
    readonly waitForKeychain?: Effect.Effect<void>;
    readonly read: Effect.Effect<
      DesktopConnectionCatalogReadResult,
      | DesktopConnectionCatalogEncryptionUnavailableError
      | DesktopConnectionCatalogStoreReadError
      | DesktopConnectionCatalogStoreDocumentDecodeError
      | DesktopConnectionCatalogStoreDecodeError
      | DesktopConnectionCatalogStoreMigrationError
      | DesktopConnectionCatalogStoreProtectionError
      | DesktopConnectionCatalogStoreWriteError
    >;
    readonly set: (
      catalog: string,
    ) => Effect.Effect<
      boolean,
      | DesktopConnectionCatalogStoreWriteError
      | DesktopConnectionCatalogStoreProtectionError
      | DesktopConnectionCatalogEncryptionUnavailableError
    >;
    /** Why the last read replaced an unreadable catalog, so startup can say so instead of looking fresh. */
    readonly recovery: Effect.Effect<Option.Option<DesktopConnectionCatalogRecovery>>;
  }
>()("@t3tools/desktop/app/DesktopConnectionCatalogStore") {}

function decodeSecretBytes(
  catalogPath: string,
  encoded: string,
): Effect.Effect<Uint8Array, DesktopConnectionCatalogStoreDecodeError> {
  return Effect.fromResult(Base64.decode(encoded)).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreDecodeError({
          resource: "encryptedCatalog",
          catalogPath,
          cause,
        }),
    ),
  );
}

const readDocument = (
  fileSystem: FileSystem.FileSystem,
  catalogPath: string,
): Effect.Effect<
  Option.Option<EncryptedConnectionCatalogDocument>,
  DesktopConnectionCatalogStoreReadError | DesktopConnectionCatalogStoreDocumentDecodeError
> =>
  fileSystem.readFileString(catalogPath).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed<string | null>(null)
        : Effect.fail(
            new DesktopConnectionCatalogStoreReadError({
              catalogPath,
              cause: error,
            }),
          ),
    ),
    Effect.flatMap((raw) =>
      raw === null
        ? Effect.succeed(Option.none<EncryptedConnectionCatalogDocument>())
        : decodeEncryptedConnectionCatalogDocumentJson(raw).pipe(
            Effect.asSome,
            Effect.mapError(
              (cause) =>
                new DesktopConnectionCatalogStoreDocumentDecodeError({
                  catalogPath,
                  cause,
                }),
            ),
          ),
    ),
  );

const writeDocument = Effect.fn("desktop.connectionCatalogStore.writeDocument")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly catalogPath: string;
  readonly document: EncryptedConnectionCatalogDocument;
  readonly suffix: string;
}): Effect.fn.Return<void, DesktopConnectionCatalogStoreWriteError> {
  const directory = input.path.dirname(input.catalogPath);
  const tempPath = `${input.catalogPath}.${process.pid}.${input.suffix}.tmp`;
  const encoded = yield* encodeEncryptedConnectionCatalogDocumentJson(input.document).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreWriteError({
          operation: "encode-document",
          path: input.catalogPath,
          cause,
        }),
    ),
  );
  yield* input.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreWriteError({
          operation: "create-directory",
          path: directory,
          cause,
        }),
    ),
  );
  yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, `${encoded}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "write-temporary-file",
            path: tempPath,
            cause,
          }),
      ),
    );
    yield* input.fileSystem.rename(tempPath, input.catalogPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "replace-catalog-file",
            path: input.catalogPath,
            cause,
          }),
      ),
    );
  }).pipe(
    Effect.ensuring(
      input.fileSystem.remove(tempPath, { force: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove a temporary connection catalog file.", {
            tempPath,
            error,
          }),
        ),
      ),
    ),
  );
});

function connectionId(prefix: "bearer" | "ssh", environmentId: string): string {
  return `${prefix}:${environmentId}`;
}

const migrateSavedEnvironmentRecords = Effect.fn(
  "desktop.connectionCatalogStore.migrateSavedEnvironmentRecords",
)(function* (
  records: readonly PersistedSavedEnvironmentRecord[],
  savedEnvironments: DesktopSavedEnvironments.DesktopSavedEnvironments["Service"],
  catalogPath: string,
  skipSecrets = false,
): Effect.fn.Return<
  RuntimeConnectionCatalogDocumentType,
  DesktopConnectionCatalogStoreMigrationError
> {
  const targets: Array<RuntimeConnectionCatalogDocumentType["targets"][number]> = [];
  const profiles: Array<RuntimeConnectionCatalogDocumentType["profiles"][number]> = [];
  const credentials: Array<RuntimeConnectionCatalogDocumentType["credentials"][number]> = [];

  for (const record of records) {
    if (record.relayManaged !== undefined) continue;

    if (record.desktopSsh !== undefined) {
      const id = connectionId("ssh", record.environmentId);
      targets.push(
        new SshConnectionTarget({
          environmentId: record.environmentId,
          label: record.label,
          connectionId: id,
        }),
      );
      profiles.push(
        new SshConnectionProfile({
          connectionId: id,
          environmentId: record.environmentId,
          label: record.label,
          target: record.desktopSsh,
        }),
      );
      continue;
    }

    const id = connectionId("bearer", record.environmentId);
    targets.push(
      new BearerConnectionTarget({
        environmentId: record.environmentId,
        label: record.label,
        connectionId: id,
      }),
    );
    profiles.push(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: record.environmentId,
        label: record.label,
        httpBaseUrl: record.httpBaseUrl,
        wsBaseUrl: record.wsBaseUrl,
      }),
    );
    if (skipSecrets) continue;
    const token = yield* savedEnvironments.getSecret(record.environmentId).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "read-legacy-secret",
            catalogPath,
            environmentId: record.environmentId,
            cause,
          }),
      ),
    );
    if (Option.isSome(token)) {
      credentials.push({
        connectionId: id,
        credential: new BearerConnectionCredential({ token: token.value }),
      });
    }
  }

  return {
    schemaVersion: 1,
    targets,
    profiles,
    credentials,
    remoteDpopTokens: [],
    disabledEnvironmentIds: [],
    pinnedEnvironmentIds: [],
  };
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const random = yield* SecureRandom.SecureRandom;
  const savedEnvironments = yield* DesktopSavedEnvironments.DesktopSavedEnvironments;
  const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
  const recoveredCatalog = yield* Ref.make(Option.none<string>());
  const recoveryRef = yield* Ref.make(Option.none<DesktopConnectionCatalogRecovery>());
  const encryptionAvailable = safeStorage.isEncryptionAvailable.pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreProtectionError({
          operation: "check-encryption-availability",
          catalogPath,
          cause,
        }),
    ),
  );

  const requireEncryption = Effect.gen(function* () {
    if (!(yield* encryptionAvailable)) {
      return yield* new DesktopConnectionCatalogEncryptionUnavailableError({ catalogPath });
    }
  });

  const decryptDocument = (document: EncryptedConnectionCatalogDocument) =>
    decodeSecretBytes(catalogPath, document.encryptedCatalog).pipe(
      Effect.flatMap((encryptedCatalog) =>
        safeStorage.decryptString(encryptedCatalog).pipe(
          Effect.mapError(
            (cause) =>
              new DesktopConnectionCatalogStoreProtectionError({
                operation: "decrypt-catalog",
                catalogPath,
                cause,
              }),
          ),
        ),
      ),
    );

  // A catalog this build cannot decrypt or decode may still hold another build's saved
  // environments and credentials, so a save copies it aside instead of destroying it.
  const keepUnreadableCatalog = Effect.gen(function* () {
    if (Option.isSome(yield* Ref.get(recoveryRef))) return;
    const readable = yield* readDocument(fileSystem, catalogPath).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(true),
          onSome: (document) =>
            decryptDocument(document).pipe(
              Effect.flatMap(decodeRuntimeConnectionCatalogDocumentJson),
              Effect.as(true),
            ),
        }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (readable) {
      return;
    }
    const keptPath = `${catalogPath}.unreadable-${yield* Clock.currentTimeMillis}`;
    yield* fileSystem.copyFile(catalogPath, keptPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "keep-unreadable-catalog",
            path: keptPath,
            cause,
          }),
      ),
    );
    yield* Effect.logWarning("Kept an unreadable connection catalog before replacing it.", {
      keptPath,
    });
  });

  const writeCatalog = Effect.fn("desktop.connectionCatalogStore.writeCatalog")(function* (
    catalog: string,
  ) {
    const encryptedCatalog = Base64.encode(
      yield* safeStorage.encryptString(catalog).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopConnectionCatalogStoreProtectionError({
              operation: "encrypt-catalog",
              catalogPath,
              cause,
            }),
        ),
      ),
    );
    const suffix = (yield* random.uuidV4()).replace(/-/g, "");
    yield* writeDocument({
      fileSystem,
      path,
      catalogPath,
      document: { version: 1, encryptedCatalog },
      suffix,
    });
  });

  // A catalog written by another build's identity cannot be decrypted here, and an unreadable
  // one only makes the whole app look empty. Keep it for a future build, then start clean.
  const recoverFromUnreadableCatalog = Effect.fn(
    "desktop.connectionCatalogStore.recoverFromUnreadableCatalog",
  )(function* (
    reason: DesktopConnectionCatalogRecoveryReason,
  ): Effect.fn.Return<
    string,
    | DesktopConnectionCatalogStoreWriteError
    | DesktopConnectionCatalogStoreProtectionError
    | DesktopConnectionCatalogStoreMigrationError
  > {
    const keptPath = `${catalogPath}.unreadable-${yield* Clock.currentTimeMillis}`;
    yield* fileSystem.rename(catalogPath, keptPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "keep-unreadable-catalog",
            path: keptPath,
            cause,
          }),
      ),
    );
    const records = yield* savedEnvironments.getRegistry.pipe(Effect.orElseSucceed(() => []));
    const repaired = yield* migrateSavedEnvironmentRecords(
      records,
      savedEnvironments,
      catalogPath,
      true,
    );
    const encoded = yield* encodeRuntimeConnectionCatalogDocumentJson(repaired).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "encode-document",
            path: catalogPath,
            cause,
          }),
      ),
    );
    yield* writeCatalog(encoded);
    yield* Ref.set(recoveredCatalog, Option.some(encoded));
    yield* Ref.set(
      recoveryRef,
      Option.some({
        reason,
        catalogPath,
        keptPath,
      }),
    );
    yield* Effect.logWarning(
      "Saved desktop connections could not be read; kept the unreadable catalog and started a fresh one.",
      {
        reason,
        catalogPath,
        keptPath,
      },
    );
    return encoded;
  });

  const migrateLegacyCatalog = Effect.gen(function* () {
    const records = yield* savedEnvironments.getRegistry.pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "read-legacy-registry",
            catalogPath,
            cause,
          }),
      ),
    );
    if (records.length === 0) {
      return Option.none<string>();
    }
    yield* requireEncryption;
    const catalog = yield* migrateSavedEnvironmentRecords(records, savedEnvironments, catalogPath);
    const encoded = yield* encodeRuntimeConnectionCatalogDocumentJson(catalog).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "encode-catalog",
            catalogPath,
            cause,
          }),
      ),
    );
    yield* writeCatalog(encoded).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "persist-catalog",
            catalogPath,
            cause,
          }),
      ),
    );
    return Option.some(encoded);
  });

  const get = Effect.gen(function* () {
    const recovered = yield* Ref.get(recoveredCatalog);
    if (Option.isSome(recovered)) return recovered;
    const read = yield* readDocument(fileSystem, catalogPath).pipe(
      Effect.map((document) => ({ _tag: "Document", document }) as const),
      Effect.catchTags({
        DesktopConnectionCatalogStoreReadError: (error) =>
          Effect.succeed({ _tag: "Unreadable", reason: "read-catalog", error } as const),
        DesktopConnectionCatalogStoreDocumentDecodeError: (error) =>
          Effect.succeed({ _tag: "Unreadable", reason: "decode-catalog", error } as const),
      }),
    );
    if (read._tag === "Unreadable") {
      yield* requireEncryption;
      return Option.some(yield* recoverFromUnreadableCatalog(read.reason));
    }
    if (Option.isNone(read.document)) {
      return yield* migrateLegacyCatalog;
    }
    yield* requireEncryption;
    return yield* decryptDocument(read.document.value).pipe(
      Effect.tap((raw) =>
        decodeRuntimeConnectionCatalogDocumentJson(raw).pipe(
          Effect.mapError(
            (cause) => new DesktopConnectionCatalogStoreDocumentDecodeError({ catalogPath, cause }),
          ),
        ),
      ),
      Effect.asSome,
      Effect.catchTags({
        DesktopConnectionCatalogStoreDecodeError: () =>
          recoverFromUnreadableCatalog("decode-catalog").pipe(Effect.asSome),
        DesktopConnectionCatalogStoreDocumentDecodeError: () =>
          recoverFromUnreadableCatalog("decode-catalog").pipe(Effect.asSome),
        DesktopConnectionCatalogStoreProtectionError: (error) =>
          error.operation === "decrypt-catalog"
            ? recoverFromUnreadableCatalog("decrypt-catalog").pipe(Effect.asSome)
            : Effect.fail(error),
      }),
    );
  }).pipe(Effect.withSpan("desktop.connectionCatalogStore.get"));

  return DesktopConnectionCatalogStore.of({
    get,
    waitForKeychain: safeStorage.waitForKeychain ?? Effect.void,
    read: Effect.gen(function* () {
      const catalog = Option.getOrNull(yield* get);
      const recovery = yield* Ref.get(recoveryRef);
      return {
        catalog,
        catalogError: Option.isSome(recovery)
          ? {
              reason: "unreadable" as const,
              message: "Your saved environments could not be decrypted.",
              keptPath: recovery.value.keptPath,
            }
          : null,
      };
    }).pipe(
      Effect.catchTags({
        DesktopConnectionCatalogEncryptionUnavailableError: (error) =>
          Effect.succeed({
            catalog: null,
            catalogError: { reason: "encryption-unavailable" as const, message: error.message },
          }),
      }),
    ),
    set: Effect.fn("desktop.connectionCatalogStore.set")(function* (catalog) {
      yield* requireEncryption;
      yield* keepUnreadableCatalog;
      yield* writeCatalog(catalog);
      if (Option.isSome(yield* Ref.get(recoveryRef)))
        yield* Ref.set(recoveredCatalog, Option.some(catalog));
      return true;
    }),
    recovery: Ref.get(recoveryRef),
  });
});

export const layer = Layer.effect(DesktopConnectionCatalogStore, make);
