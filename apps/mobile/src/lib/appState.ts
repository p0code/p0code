import { useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";

type Listener = () => void;

export function subscribeAppState(onChange: Listener): () => void {
  const subscription = AppState.addEventListener("change", () => onChange());
  return () => subscription.remove();
}

export function isAppActive(): boolean {
  return AppState.currentState === "active";
}

/** Runs `onActive` each time the app returns to the foreground. */
export function subscribeAppActive(onActive: Listener): () => void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") onActive();
  });
  return () => subscription.remove();
}

export function useAppActive(): boolean {
  return useSyncExternalStore(subscribeAppState, isAppActive);
}

function isAppForeground(): boolean {
  return AppState.currentState !== "background";
}

/**
 * True unless the app is backgrounded. Unlike useAppActive, the transient
 * "inactive" state (Control Center, the app switcher, a system prompt) still
 * counts as foreground, so live streams do not reconnect around it.
 */
export function useAppForeground(): boolean {
  return useSyncExternalStore(subscribeAppState, isAppForeground);
}

/**
 * Runs `run` every `intervalMs` while the app is foregrounded. Backgrounding stops the timer, and
 * returning runs once at once, as an iOS timer that came due while suspended would.
 */
export function startForegroundInterval(run: Listener, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const sync = () => {
    if (isAppForeground() === (timer !== null)) return;
    if (timer === null) {
      timer = setInterval(run, intervalMs);
      return;
    }
    clearInterval(timer);
    timer = null;
  };
  sync();
  const unsubscribe = subscribeAppState(() => {
    const wasStopped = timer === null;
    sync();
    if (wasStopped && timer !== null) run();
  });
  return () => {
    unsubscribe();
    if (timer !== null) clearInterval(timer);
  };
}

// Null until the native seed resolves; read as reduced so animated consumers
// never start motion a reduce-motion user has turned off.
let reduceMotionEnabled: boolean | null = null;
const reduceMotionListeners = new Set<Listener>();
let observingReduceMotion = false;

function setReduceMotionEnabled(next: boolean) {
  if (next === reduceMotionEnabled) return;
  reduceMotionEnabled = next;
  for (const listener of reduceMotionListeners) listener();
}

export function subscribeReduceMotion(onChange: Listener): () => void {
  reduceMotionListeners.add(onChange);
  // The native listener outlives its subscribers so the value stays current between them. Dropping
  // it made every thread open start from unknown and re-render each feed row when the seed landed.
  if (!observingReduceMotion) {
    observingReduceMotion = true;
    AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotionEnabled);
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotionEnabled, () => undefined);
  }
  return () => {
    reduceMotionListeners.delete(onChange);
  };
}

export function readReduceMotionEnabled(): boolean {
  return reduceMotionEnabled ?? true;
}

export function useReduceMotionEnabled(): boolean {
  return useSyncExternalStore(subscribeReduceMotion, readReduceMotionEnabled);
}
