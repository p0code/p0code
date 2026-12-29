import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly waitForKeychain?: Effect.Effect<void>;
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

// How long callers wait for a Keychain that has not answered, counted from the first ask.
export const KEYCHAIN_ANSWER_WAIT = Duration.seconds(3);

interface KeychainLookup {
  readonly askedAt: number;
  readonly answer: Promise<boolean>;
  available?: boolean;
}

function askKeychain(askedAt: number): KeychainLookup {
  const lookup: KeychainLookup = {
    askedAt,
    // isAsyncEncryptionAvailable() resolves true even after a refusal; only encrypting needs the key.
    answer: Electron.safeStorage.encryptStringAsync("p0code").then(
      () => (lookup.available = true),
      () => (lookup.available = false),
    ),
  };
  return lookup;
}

// The synchronous safeStorage calls hold the main process for as long as a Keychain prompt is
// open. The asynchronous ones read the same key on a worker thread and write the same "v10"
// bytes. Electron reads that key once per run, so a refusal stands until the app restarts.
const makeMacOperations = () => {
  let lookup: KeychainLookup | undefined;
  return {
    // Join only the original prompt. The initial read must stay bounded even while unattended.
    waitForKeychain: Effect.promise(async () => {
      await lookup?.answer;
    }),
    // Check this before encrypting or decrypting: those two wait without limit.
    isEncryptionAvailable: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* Effect.try({
        try: () => (lookup ??= askKeychain(now)),
        catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
      });
      if (current.available !== undefined) return current.available;
      const remaining = current.askedAt + Duration.toMillis(KEYCHAIN_ANSWER_WAIT) - now;
      const answered = yield* Effect.promise(() => current.answer).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
      );
      return Option.getOrElse(answered, () => false);
    }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value: string) {
      return Effect.tryPromise({
        try: () => Electron.safeStorage.encryptStringAsync(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value: Uint8Array) {
      return Effect.tryPromise({
        try: async () => (await Electron.safeStorage.decryptStringAsync(Buffer.from(value))).result,
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      });
    }),
  };
};

// Windows never prompts. Linux's asynchronous providers fall back to a built-in key when the
// secret service refuses, which would make saved data look unreadable, so it stays synchronous.
const makeSyncOperations = () => ({
  isEncryptionAvailable: Effect.try({
    try: () => Electron.safeStorage.isEncryptionAvailable(),
    catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
  }),
  encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value: string) {
    return Effect.try({
      try: () => Electron.safeStorage.encryptString(value),
      catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
    });
  }),
  decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value: Uint8Array) {
    return Effect.try({
      try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
      catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
    });
  }),
});

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  return ElectronSafeStorage.of({
    ...(platform === "darwin" ? makeMacOperations() : makeSyncOperations()),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
