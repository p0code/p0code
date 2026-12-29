import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
} as const;
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect(
    "keeps an in-memory catalog usable without overwriting unavailable secure storage",
    () =>
      Effect.gen(function* () {
        const write = vi.fn(() => Effect.void);
        const store = yield* ConnectionStorage.makeCatalogStore({
          read: Effect.succeed({
            catalog: null,
            catalogError: { reason: "encryption-unavailable", message: "Unlock keychain" },
          }),
          readAfterUnlock: Effect.succeed({
            catalog: encodeCatalog(emptyCatalog),
            catalogError: null,
          }),
          write,
        });
        yield* store.update((catalog) => ({
          ...catalog,
          disabledEnvironmentIds: [EnvironmentId.make("memory")],
        }));
        yield* store.restoreAfterUnlock;
        yield* store.update((catalog) => ({
          ...catalog,
          pinnedEnvironmentIds: [EnvironmentId.make("pinned")],
        }));
        expect(yield* store.read).toMatchObject({
          _tag: "loaded",
          catalog: { disabledEnvironmentIds: ["memory"] },
        });
        expect(write).not.toHaveBeenCalled();
        expect((yield* store.catalogError)?.reason).toBe("encryption-unavailable");
      }),
  );
  it.effect("propagates desktop recovery with the preserved copy path", () =>
    Effect.gen(function* () {
      const error = {
        reason: "unreadable",
        message: "Cannot decrypt",
        keptPath: "/home/catalog.unreadable-1",
      } as const;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed({ catalog: encodeCatalog(emptyCatalog), catalogError: error }),
        write: () => Effect.void,
      });
      expect(yield* store.read).toEqual({ _tag: "loaded", catalog: emptyCatalog });
      expect(yield* store.catalogError).toEqual(error);
    }),
  );
  it.effect("keeps an unreadable catalog as it is and reports it instead of starting empty", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) =>
          Effect.sync(() => {
            quarantined.push(raw);
            return "catalog:unreadable:1";
          }),
      });

      expect(yield* store.read).toMatchObject({
        _tag: "unreadable",
        preservedKey: "catalog:unreadable:1",
      });
      expect(quarantined).toEqual(["{not-json"]);
      // The unreadable value is never replaced by an empty catalog.
      expect(writes).toHaveLength(0);
      // A write through the store fails instead of overwriting it either.
      expect(yield* store.update((document) => document).pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(writes).toHaveLength(0);
    }),
  );

  it.effect("starts the runtime with a visible error when the catalog read fails", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const real = EnvironmentId.make("real");
      const stored = encodeCatalog({ ...emptyCatalog, disabledEnvironmentIds: [real] });
      const writes: string[] = [];
      let failReads = true;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.suspend(() => (failReads ? Effect.fail(failure) : Effect.succeed(stored))),
        write: (raw) =>
          Effect.sync(() => {
            writes.push(raw);
          }),
      });

      expect(yield* store.read).toEqual({ _tag: "loaded", catalog: emptyCatalog });
      expect(yield* store.catalogError).toEqual({
        reason: "read-failed",
        message: failure.message,
      });
      // An update derived from the failed read fails instead of overwriting the saved catalog.
      expect(
        yield* store
          .update((document) => ({ ...document, pinnedEnvironmentIds: [real] }))
          .pipe(Effect.flip),
      ).toBeInstanceOf(ConnectionTransientError);
      expect(writes).toHaveLength(0);

      // The failure was not cached as an empty catalog: once reads work again, the real
      // catalog is back and updates persist on top of it.
      failReads = false;
      expect(yield* store.read).toMatchObject({
        _tag: "loaded",
        catalog: { disabledEnvironmentIds: [real] },
      });
      expect(yield* store.catalogError).toBeNull();
      yield* store.update((document) => ({ ...document, pinnedEnvironmentIds: [real] }));
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toMatchObject({
        disabledEnvironmentIds: [real],
        pinnedEnvironmentIds: [real],
      });
    }),
  );

  it.effect("never persists an update after a desktop read reports read-failed", () =>
    Effect.gen(function* () {
      const write = vi.fn(() => Effect.void);
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed({
          catalog: null,
          catalogError: { reason: "read-failed", message: "bridge unavailable" },
        }),
        write,
      });

      expect(yield* store.read).toMatchObject({ _tag: "loaded", catalog: emptyCatalog });
      expect(yield* store.update((document) => document).pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(write).not.toHaveBeenCalled();
    }),
  );

  it.effect("a write keeps what another tab stored after this tab last read", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(emptyCatalog);
      const backend = {
        read: Effect.sync(() => stored),
        write: (raw: string) => Effect.sync(() => void (stored = raw)),
      };
      const first = yield* ConnectionStorage.makeCatalogStore(backend);
      const second = yield* ConnectionStorage.makeCatalogStore(backend);
      yield* second.read;
      const removed = EnvironmentId.make("removed");

      yield* first.update((document) => ({ ...document, removedEnvironmentIds: [removed] }));
      yield* second.update((document) => ({ ...document, disabledEnvironmentIds: [removed] }));

      expect(decodeCatalog(stored)).toMatchObject({
        disabledEnvironmentIds: [removed],
        removedEnvironmentIds: [removed],
      });
      expect(yield* first.read).toMatchObject({
        _tag: "loaded",
        catalog: { disabledEnvironmentIds: [] },
      });
      expect((yield* first.readStored).disabledEnvironmentIds).toEqual([removed]);
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
