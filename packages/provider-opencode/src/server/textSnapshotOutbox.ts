import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

type ProviderEvent = ProviderAdapter.ProviderAdapterV2Event;

const TEXT_SNAPSHOT_INTERVAL = "50 millis";

/**
 * Every text snapshot carries the whole text so far, so sending one per delta is quadratic. The
 * first snapshot of a text goes out at once; while its interval runs, only the newest is held.
 * Every other event sends held snapshots first, so the queue keeps the order OpenCode reported.
 */
export const makeTextSnapshotOutbox = (
  queue: Queue.Enqueue<ProviderEvent, Cause.Done>,
  scope: Scope.Scope,
) => {
  const intervals = new Map<string, { held: ReadonlyArray<ProviderEvent> }>();
  let closed = false;

  // Synchronous, so a timer can never interleave with the event that overtakes it.
  const send = (events: ReadonlyArray<ProviderEvent>) => {
    for (const interval of intervals.values()) {
      Queue.offerAllUnsafe(queue, interval.held);
      interval.held = [];
    }
    Queue.offerAllUnsafe(queue, events);
  };

  const openInterval = (key: string) => {
    const interval: { held: ReadonlyArray<ProviderEvent> } = { held: [] };
    intervals.set(key, interval);
    return Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(TEXT_SNAPSHOT_INTERVAL);
        if (intervals.get(key) !== interval) return;
        if (interval.held.length === 0) {
          intervals.delete(key);
          return;
        }
        Queue.offerAllUnsafe(queue, interval.held);
        interval.held = [];
      }
    }).pipe(Effect.interruptible, Effect.forkIn(scope), Effect.asVoid);
  };

  return {
    emit: (event: ProviderEvent) => Effect.sync(() => send([event])),
    emitText: (key: string, snapshot: ReadonlyArray<ProviderEvent>, completed: boolean) =>
      Effect.uninterruptible(
        Effect.suspend(() => {
          const interval = intervals.get(key);
          if (interval !== undefined && !completed) {
            interval.held = snapshot;
            return Effect.void;
          }
          send(snapshot);
          intervals.delete(key);
          return completed || closed ? Effect.void : openInterval(key);
        }),
      ),
    /** Timers stop with the scope, so run this before it and send everything at once after. */
    close: Effect.sync(() => {
      closed = true;
      send([]);
      intervals.clear();
    }),
  };
};
