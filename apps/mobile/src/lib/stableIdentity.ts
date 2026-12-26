import { useCallback, useInsertionEffect, useRef } from "react";

export function shallowEqual(previous: object, next: object): boolean {
  const previousRecord = previous as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  const keys = Object.keys(nextRecord);
  return (
    keys.length === Object.keys(previousRecord).length &&
    keys.every(
      (key) =>
        Object.hasOwn(previousRecord, key) && Object.is(previousRecord[key], nextRecord[key]),
    )
  );
}

export function setsEqual(previous: ReadonlySet<unknown>, next: ReadonlySet<unknown>): boolean {
  if (previous.size !== next.size) return false;
  for (const value of next) if (!previous.has(value)) return false;
  return true;
}

/** Returns the last value it was given while the next one is equal to it. */
export function createReuse<T extends object>(isEqual: (previous: T, next: T) => boolean) {
  let current: T | null = null;
  return (next: T): T => {
    if (current === null || (current !== next && !isEqual(current, next))) current = next;
    return current;
  };
}

/**
 * One function identity that calls the latest handler. Only for event handlers: a value read
 * while rendering would go stale without the reader re-rendering.
 */
export function useStableHandler<Args extends readonly unknown[], Result>(
  handler: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(handler);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed handler before any layout effect or event can call it
  useInsertionEffect(() => {
    latest.current = handler;
  }, [handler]);
  return useCallback((...args: Args) => latest.current(...args), []);
}
