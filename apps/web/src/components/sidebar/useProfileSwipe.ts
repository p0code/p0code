import { useEffect, type RefObject } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

export type ProfileSwipeDirection = -1 | 1;

// W3C WheelEvent.DOM_DELTA_PIXEL; avoids referencing the browser global in Node tests.
const DOM_DELTA_PIXEL = 0;
const AXIS_LOCK_DISTANCE = 10;
const HORIZONTAL_DOMINANCE = 2;
const SWIPE_TRIGGER_DISTANCE = 60;
const GESTURE_IDLE_MS = 160;

export interface ProfileSwipeWheelInput {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly defaultPrevented: boolean;
  readonly hasNestedHorizontalScroller: boolean;
  readonly timeStamp: number;
}

export interface ProfileSwipeWheelOutcome {
  readonly direction: ProfileSwipeDirection | null;
  readonly shouldPreventDefault: boolean;
}

type SwipeState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "pending" | "tracking";
      readonly sumX: number;
      readonly absX: number;
      readonly absY: number;
      readonly lastEventAt: number;
    }
  | {
      readonly kind: "triggered";
      readonly direction: ProfileSwipeDirection;
      readonly oppositeX: number;
      readonly oppositeAbsY: number;
      readonly lastEventAt: number;
    }
  | {
      readonly kind: "ignored";
      readonly lastEventAt: number;
    };

const NO_ACTION: ProfileSwipeWheelOutcome = {
  direction: null,
  shouldPreventDefault: false,
};

function isHorizontallyDominant(absX: number, absY: number): boolean {
  return absX > HORIZONTAL_DOMINANCE * absY;
}

export function createProfileSwipeRecognizer() {
  let state: SwipeState = { kind: "idle" };

  const onWheel = (input: ProfileSwipeWheelInput): ProfileSwipeWheelOutcome => {
    const now = input.timeStamp;
    if (state.kind !== "idle" && now - state.lastEventAt >= GESTURE_IDLE_MS) {
      state = { kind: "idle" };
    }

    if (
      input.defaultPrevented ||
      input.ctrlKey ||
      input.metaKey ||
      input.altKey ||
      input.shiftKey ||
      input.deltaMode !== DOM_DELTA_PIXEL ||
      input.hasNestedHorizontalScroller
    ) {
      if (state.kind === "triggered") {
        state = { ...state, oppositeX: 0, oppositeAbsY: 0, lastEventAt: now };
      } else {
        state = { kind: "ignored", lastEventAt: now };
      }
      return NO_ACTION;
    }

    const { deltaX, deltaY } = input;
    if (deltaX === 0 && deltaY === 0) {
      // Zero-delta markers can precede macOS inertia, so keep triggered/ignored locked.
      if (state.kind === "pending" || state.kind === "tracking") {
        state = { kind: "idle" };
      } else if (state.kind !== "idle") {
        state = { ...state, lastEventAt: now };
      }
      return NO_ACTION;
    }

    if (state.kind === "ignored") {
      state = { kind: "ignored", lastEventAt: now };
      return NO_ACTION;
    }

    if (state.kind === "triggered") {
      const absDx = Math.abs(deltaX);
      const absDy = Math.abs(deltaY);
      if (absDy >= AXIS_LOCK_DISTANCE && absDy > absDx) {
        state = { kind: "ignored", lastEventAt: now };
        return NO_ACTION;
      }

      // Same-direction tail events belong to the gesture or its inertia.
      if (deltaX * state.direction > 0) {
        state = { ...state, oppositeX: 0, oppositeAbsY: 0, lastEventAt: now };
        return { direction: null, shouldPreventDefault: absDx > absDy };
      }

      if (deltaX * state.direction < 0) {
        const oppositeX = state.oppositeX + deltaX;
        const oppositeAbsX = Math.abs(oppositeX);
        const oppositeAbsY = state.oppositeAbsY + absDy;
        if (
          oppositeAbsX + oppositeAbsY >= AXIS_LOCK_DISTANCE &&
          !isHorizontallyDominant(oppositeAbsX, oppositeAbsY)
        ) {
          state = { kind: "ignored", lastEventAt: now };
          return NO_ACTION;
        }
        if (
          oppositeAbsX >= SWIPE_TRIGGER_DISTANCE &&
          isHorizontallyDominant(oppositeAbsX, oppositeAbsY)
        ) {
          const nextDirection: ProfileSwipeDirection = state.direction === 1 ? -1 : 1;
          state = {
            kind: "triggered",
            direction: nextDirection,
            oppositeX: 0,
            oppositeAbsY: 0,
            lastEventAt: now,
          };
          return { direction: nextDirection, shouldPreventDefault: true };
        }
        state = { ...state, oppositeX, oppositeAbsY, lastEventAt: now };
        return {
          direction: null,
          shouldPreventDefault:
            oppositeAbsX >= AXIS_LOCK_DISTANCE &&
            isHorizontallyDominant(oppositeAbsX, oppositeAbsY),
        };
      }

      state = { ...state, lastEventAt: now };
      return NO_ACTION;
    }

    const sumX = (state.kind === "idle" ? 0 : state.sumX) + deltaX;
    const absX = (state.kind === "idle" ? 0 : state.absX) + Math.abs(deltaX);
    const absY = (state.kind === "idle" ? 0 : state.absY) + Math.abs(deltaY);

    if (absX + absY < AXIS_LOCK_DISTANCE) {
      state = { kind: "pending", sumX, absX, absY, lastEventAt: now };
      return NO_ACTION;
    }

    if (!isHorizontallyDominant(absX, absY)) {
      state = { kind: "ignored", lastEventAt: now };
      return NO_ACTION;
    }

    if (Math.abs(sumX) >= SWIPE_TRIGGER_DISTANCE) {
      const direction: ProfileSwipeDirection = sumX > 0 ? 1 : -1;
      state = {
        kind: "triggered",
        direction,
        oppositeX: 0,
        oppositeAbsY: 0,
        lastEventAt: now,
      };
      return { direction, shouldPreventDefault: true };
    }

    state = { kind: "tracking", sumX, absX, absY, lastEventAt: now };
    return { direction: null, shouldPreventDefault: true };
  };

  const onGestureBegin = () => {
    if (state.kind === "triggered" || state.kind === "ignored") {
      state = { kind: "idle" };
    }
  };

  const onGestureEnd = () => {
    state = { kind: "idle" };
  };

  return { onWheel, onGestureBegin, onGestureEnd };
}

function isElementNode(value: unknown): value is Element {
  return typeof value === "object" && value !== null && "nodeType" in value && value.nodeType === 1;
}

function collectElementsWithinContainer(
  event: Pick<WheelEvent, "target"> & { readonly composedPath?: () => ReadonlyArray<EventTarget> },
  container: EventTarget,
): Element[] {
  const composedPath = typeof event.composedPath === "function" ? event.composedPath() : undefined;
  if (composedPath && composedPath.length > 0) {
    const pathElements: Element[] = [];
    for (const entry of composedPath) {
      if (isElementNode(entry)) {
        pathElements.push(entry);
      }
      if (entry === container) return pathElements;
    }
  }

  const elements: Element[] = [];
  const target = event.target;
  let current: Element | null = isElementNode(target)
    ? target
    : target !== null && "parentElement" in target && isElementNode(target.parentElement)
      ? target.parentElement
      : null;
  while (current !== null) {
    elements.push(current);
    if (current === container) break;
    current = current.parentElement;
  }
  return elements;
}

function readOverflowX(element: Element): string {
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    return view.getComputedStyle(element).overflowX;
  }
  if (typeof globalThis.getComputedStyle === "function") {
    return globalThis.getComputedStyle(element).overflowX;
  }
  return "";
}

export function hasNestedHorizontalScroller(
  event: Pick<WheelEvent, "target"> & { readonly composedPath?: () => ReadonlyArray<EventTarget> },
  container: EventTarget,
): boolean {
  for (const element of collectElementsWithinContainer(event, container)) {
    // Allow 1px subpixel rounding without treating non-scrollable rows as horizontal scrollers.
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const tagName = element.tagName.toUpperCase();
    if (tagName === "INPUT" || tagName === "TEXTAREA") return true;
    const overflowX = readOverflowX(element);
    if (overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay") {
      return true;
    }
  }
  return false;
}

export function attachProfileSwipe(
  element: HTMLElement,
  onStep: (direction: ProfileSwipeDirection) => void,
): () => void {
  const recognizer = createProfileSwipeRecognizer();

  const handleWheel = (event: WheelEvent) => {
    const timeStamp =
      typeof event.timeStamp === "number" && Number.isFinite(event.timeStamp) && event.timeStamp > 0
        ? event.timeStamp
        : Date.now();
    const outcome = recognizer.onWheel({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      defaultPrevented: event.defaultPrevented,
      hasNestedHorizontalScroller: hasNestedHorizontalScroller(event, element),
      timeStamp,
    });
    if (outcome.shouldPreventDefault && event.cancelable !== false) {
      event.preventDefault();
    }
    if (outcome.direction !== null) {
      onStep(outcome.direction);
    }
  };

  element.addEventListener("wheel", handleWheel, { passive: false });
  const ownerWindow =
    element.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const bridge = ownerWindow?.desktopBridge;
  const unsubscribeScrollBegin = bridge?.onTrackpadScrollBegin(() => recognizer.onGestureBegin());
  const unsubscribeScrollEnd = bridge?.onTrackpadScrollEnd(() => recognizer.onGestureEnd());

  return () => {
    element.removeEventListener("wheel", handleWheel);
    unsubscribeScrollBegin?.();
    unsubscribeScrollEnd?.();
  };
}

/**
 * Steps between profiles on a horizontal two-finger trackpad swipe over the sidebar.
 */
export function useProfileSwipe(
  ref: RefObject<HTMLElement | null> | null | undefined,
  onStep: (direction: ProfileSwipeDirection) => void,
): void {
  const stableOnStep = useStableCallback(onStep);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches wheel and desktop trackpad gesture listeners to the sidebar ref
  useEffect(() => {
    const element = ref?.current;
    if (!element) return;
    element.setAttribute("data-profile-swipe", "");
    const detach = attachProfileSwipe(element, stableOnStep);
    return () => {
      detach();
      element.removeAttribute("data-profile-swipe");
    };
  }, [ref, stableOnStep]);
}
