import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachProfileSwipe,
  createProfileSwipeRecognizer,
  hasNestedHorizontalScroller,
  type ProfileSwipeDirection,
  type ProfileSwipeWheelInput,
} from "./useProfileSwipe";

function wheelInput(overrides: Partial<ProfileSwipeWheelInput> = {}): ProfileSwipeWheelInput {
  return {
    deltaX: 0,
    deltaY: 0,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    hasNestedHorizontalScroller: false,
    timeStamp: 100,
    ...overrides,
  };
}

interface FakeElement {
  readonly nodeType: 1;
  readonly tagName: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly overflowX: string;
  parentElement: FakeElement | null;
  readonly ownerDocument: {
    readonly defaultView: {
      readonly getComputedStyle: (element: Element) => { readonly overflowX: string };
      desktopBridge?: {
        readonly onTrackpadScrollBegin: (listener: () => void) => () => void;
        readonly onTrackpadScrollEnd: (listener: () => void) => () => void;
      };
    };
  };
  addEventListener: (
    type: string,
    listener: (event: WheelEvent) => void,
    options?: AddEventListenerOptions,
  ) => void;
  removeEventListener: (type: string, listener: (event: WheelEvent) => void) => void;
}

function makeFakeElement(
  options: {
    readonly tagName?: string;
    readonly scrollWidth?: number;
    readonly clientWidth?: number;
    readonly overflowX?: string;
    readonly parentElement?: FakeElement | null;
    readonly desktopBridge?: FakeElement["ownerDocument"]["defaultView"]["desktopBridge"];
  } = {},
) {
  const listeners = new Map<string, Set<(event: WheelEvent) => void>>();
  const defaultView: FakeElement["ownerDocument"]["defaultView"] = {
    getComputedStyle: (el) => ({
      overflowX: (el as unknown as FakeElement).overflowX ?? "visible",
    }),
    ...(options.desktopBridge ? { desktopBridge: options.desktopBridge } : {}),
  };

  const element: FakeElement = {
    nodeType: 1,
    tagName: options.tagName ?? "DIV",
    scrollWidth: options.scrollWidth ?? 260,
    clientWidth: options.clientWidth ?? 260,
    overflowX: options.overflowX ?? "visible",
    parentElement: options.parentElement ?? null,
    ownerDocument: { defaultView },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };

  const dispatchWheel = (
    overrides: Partial<
      Pick<
        WheelEvent,
        | "deltaX"
        | "deltaY"
        | "deltaMode"
        | "ctrlKey"
        | "metaKey"
        | "altKey"
        | "shiftKey"
        | "defaultPrevented"
        | "cancelable"
        | "timeStamp"
      >
    > & {
      readonly target?: EventTarget | null;
      readonly composedPath?: () => ReadonlyArray<EventTarget>;
    },
  ) => {
    const preventDefault = vi.fn();
    const event = {
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      cancelable: true,
      timeStamp: 100,
      target: element as unknown as EventTarget,
      preventDefault,
      ...overrides,
    } as unknown as WheelEvent;
    for (const listener of listeners.get("wheel") ?? []) {
      listener(event);
    }
    return { preventDefault };
  };

  return {
    element,
    asHtmlElement: element as unknown as HTMLElement,
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    dispatchWheel,
  };
}

describe("createProfileSwipeRecognizer", () => {
  it.each([
    ["swipes forward (+1) on positive horizontal deltas", [18, 22, 24], 1],
    ["swipes backward (-1) on negative horizontal deltas", [-18, -22, -24], -1],
  ] as const)("%s", (_name, deltas, expected) => {
    const recognizer = createProfileSwipeRecognizer();
    const steps: ProfileSwipeDirection[] = [];
    let timeStamp = 100;
    for (const deltaX of deltas) {
      const outcome = recognizer.onWheel(wheelInput({ deltaX, timeStamp }));
      if (outcome.direction !== null) steps.push(outcome.direction);
      timeStamp += 16;
    }
    expect(steps).toEqual([expected]);
  });

  it("emits only one step across active swipe, liftoff marker, and long inertia tail, then allows a new swipe after idle", () => {
    const recognizer = createProfileSwipeRecognizer();
    const steps: ProfileSwipeDirection[] = [];
    let timeStamp = 100;

    // Active swipe + decaying macOS momentum with widening gaps near the tail.
    const gestureDeltas: ReadonlyArray<readonly [number, number]> = [
      [15, 16],
      [25, 16],
      [28, 16],
      [24, 16],
      [0, 16],
      [20, 16],
      [17, 16],
      [14, 16],
      [11, 16],
      [8, 20],
      [6, 25],
      [4, 40],
      [2, 60],
      [1, 90],
      [1, 110],
    ];
    for (const [deltaX, gap] of gestureDeltas) {
      timeStamp += gap;
      const outcome = recognizer.onWheel(wheelInput({ deltaX, timeStamp }));
      if (outcome.direction !== null) steps.push(outcome.direction);
    }
    expect(steps).toEqual([1]);

    // After an idle gap past the gesture timeout, a new swipe triggers cleanly.
    timeStamp += 200;
    for (const deltaX of [25, 25, 20]) {
      const outcome = recognizer.onWheel(wheelInput({ deltaX, timeStamp }));
      if (outcome.direction !== null) steps.push(outcome.direction);
      timeStamp += 16;
    }
    expect(steps).toEqual([1, 1]);
  });

  it("handles immediate opposite-direction reversal while ignoring tiny bounce noise during inertia", () => {
    const recognizer = createProfileSwipeRecognizer();
    const steps: ProfileSwipeDirection[] = [];
    let timeStamp = 100;

    const push = (deltaX: number, deltaY = 0) => {
      const outcome = recognizer.onWheel(wheelInput({ deltaX, deltaY, timeStamp }));
      if (outcome.direction !== null) steps.push(outcome.direction);
      timeStamp += 16;
      return outcome;
    };

    push(30);
    push(35);
    expect(steps).toEqual([1]);

    // Tiny opposite noise followed by continuing inertia must not re-arm +1.
    push(-2);
    push(20);
    push(20);
    push(25);
    expect(steps).toEqual([1]);

    // Deliberate opposite swipe triggers -1, and its own inertia stays suppressed.
    push(-25);
    push(-25);
    push(-20);
    push(-18);
    push(-14);
    expect(steps).toEqual([1, -1]);
  });

  it("ignores vertical and diagonal gestures without preventing default", () => {
    const scenarios: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
      // Pure vertical scroll
      [
        [0, 30],
        [0, 40],
        [0, 40],
      ],
      // 45-degree diagonal swipe
      [
        [25, 25],
        [25, 25],
        [25, 25],
      ],
      // Vertical scroll with initial slight horizontal drift
      [
        [-5, 3],
        [-4, 15],
        [-4, 15],
        [-20, 40],
      ],
      // Starts horizontal, then curves diagonally before threshold
      [
        [15, 0],
        [15, 20],
        [20, 20],
        [20, 10],
      ],
      // Single large diagonal event
      [[80, 50]],
    ];

    for (const events of scenarios) {
      const recognizer = createProfileSwipeRecognizer();
      let timeStamp = 100;
      for (const [deltaX, deltaY] of events) {
        const outcome = recognizer.onWheel(wheelInput({ deltaX, deltaY, timeStamp }));
        expect(outcome.direction).toBeNull();
        // Only the initial horizontal twitch before curving diagonal may preventDefault.
        if (deltaY >= Math.abs(deltaX) || Math.abs(deltaX) <= 2 * Math.abs(deltaY)) {
          expect(outcome.shouldPreventDefault).toBe(false);
        }
        timeStamp += 16;
      }
    }
  });

  it("ignores zoom, modifier-key wheels, non-pixel wheels, and already-prevented events", () => {
    const ignoredOverrides: ReadonlyArray<Partial<ProfileSwipeWheelInput>> = [
      { deltaX: 80, ctrlKey: true },
      { deltaX: 80, metaKey: true },
      { deltaX: 80, altKey: true },
      { deltaX: 80, shiftKey: true },
      { deltaX: 80, deltaMode: 1 },
      { deltaX: 80, deltaMode: 2 },
      { deltaX: 80, defaultPrevented: true },
      { deltaX: 80, hasNestedHorizontalScroller: true },
    ];

    for (const overrides of ignoredOverrides) {
      const recognizer = createProfileSwipeRecognizer();
      const outcome = recognizer.onWheel(wheelInput(overrides));
      expect(outcome).toEqual({ direction: null, shouldPreventDefault: false });
    }

    // Pressing Ctrl (zoom) mid-swipe cancels the active swipe for the rest of the gesture.
    const recognizer = createProfileSwipeRecognizer();
    expect(recognizer.onWheel(wheelInput({ deltaX: 30, timeStamp: 100 })).direction).toBeNull();
    expect(recognizer.onWheel(wheelInput({ deltaX: 10, ctrlKey: true, timeStamp: 116 }))).toEqual({
      direction: null,
      shouldPreventDefault: false,
    });
    expect(recognizer.onWheel(wheelInput({ deltaX: 80, timeStamp: 132 }))).toEqual({
      direction: null,
      shouldPreventDefault: false,
    });
  });

  it("lets vertical scrolling pass through immediately after a horizontal trigger", () => {
    const recognizer = createProfileSwipeRecognizer();
    expect(recognizer.onWheel(wheelInput({ deltaX: 70, timeStamp: 100 }))).toEqual({
      direction: 1,
      shouldPreventDefault: true,
    });
    expect(recognizer.onWheel(wheelInput({ deltaX: 0, deltaY: 25, timeStamp: 120 }))).toEqual({
      direction: null,
      shouldPreventDefault: false,
    });
  });

  it("ignores short nudges and back-and-forth wiggles below threshold", () => {
    const recognizer = createProfileSwipeRecognizer();
    let timeStamp = 100;
    for (const deltaX of [30, -30, 30, -30, 25]) {
      expect(recognizer.onWheel(wheelInput({ deltaX, timeStamp })).direction).toBeNull();
      timeStamp += 16;
    }
  });
});

describe("hasNestedHorizontalScroller", () => {
  it("detects overflowing horizontal scrollers and text inputs inside the container", () => {
    const container = makeFakeElement({ overflowX: "clip", scrollWidth: 260, clientWidth: 260 });
    const scroller = makeFakeElement({
      overflowX: "auto",
      scrollWidth: 600,
      clientWidth: 220,
      parentElement: container.element,
    });
    const child = makeFakeElement({
      overflowX: "visible",
      scrollWidth: 600,
      clientWidth: 600,
      parentElement: scroller.element,
    });

    expect(
      hasNestedHorizontalScroller(
        {
          target: child.element as unknown as EventTarget,
          composedPath: () => [
            child.element as unknown as EventTarget,
            scroller.element as unknown as EventTarget,
            container.element as unknown as EventTarget,
          ],
        },
        container.element as unknown as EventTarget,
      ),
    ).toBe(true);

    const overflowingInput = makeFakeElement({
      tagName: "INPUT",
      overflowX: "clip",
      scrollWidth: 400,
      clientWidth: 180,
      parentElement: container.element,
    });
    expect(
      hasNestedHorizontalScroller(
        { target: overflowingInput.element as unknown as EventTarget },
        container.element as unknown as EventTarget,
      ),
    ).toBe(true);
  });

  it("allows swipes over truncated titles, non-overflowing scrollers, and outer scrollers", () => {
    const outerScroller = makeFakeElement({
      overflowX: "auto",
      scrollWidth: 1200,
      clientWidth: 400,
    });
    const container = makeFakeElement({
      overflowX: "clip",
      scrollWidth: 260,
      clientWidth: 260,
      parentElement: outerScroller.element,
    });
    const nonOverflowingAuto = makeFakeElement({
      overflowX: "auto",
      scrollWidth: 260,
      clientWidth: 260,
      parentElement: container.element,
    });
    const truncatedTitle = makeFakeElement({
      overflowX: "hidden",
      scrollWidth: 420,
      clientWidth: 180,
      parentElement: nonOverflowingAuto.element,
    });

    expect(
      hasNestedHorizontalScroller(
        {
          target: truncatedTitle.element as unknown as EventTarget,
          composedPath: () => [
            truncatedTitle.element as unknown as EventTarget,
            nonOverflowingAuto.element as unknown as EventTarget,
            container.element as unknown as EventTarget,
            outerScroller.element as unknown as EventTarget,
          ],
        },
        container.element as unknown as EventTarget,
      ),
    ).toBe(false);
  });
});

describe("attachProfileSwipe", () => {
  it("wires wheel events, desktop gesture boundaries, preventDefault, and cleanup", () => {
    let onBegin: (() => void) | undefined;
    let onEnd: (() => void) | undefined;
    const unsubBegin = vi.fn();
    const unsubEnd = vi.fn();

    const sidebar = makeFakeElement({
      overflowX: "clip",
      desktopBridge: {
        onTrackpadScrollBegin: (listener) => {
          onBegin = listener;
          return unsubBegin;
        },
        onTrackpadScrollEnd: (listener) => {
          onEnd = listener;
          return unsubEnd;
        },
      },
    });
    const nestedScroller = makeFakeElement({
      overflowX: "scroll",
      scrollWidth: 500,
      clientWidth: 200,
      parentElement: sidebar.element,
    });

    const onStep = vi.fn<(direction: ProfileSwipeDirection) => void>();
    const detach = attachProfileSwipe(sidebar.asHtmlElement, onStep);
    expect(sidebar.listenerCount("wheel")).toBe(1);

    // Nested horizontal scroll is ignored and never prevented.
    const nestedResult = sidebar.dispatchWheel({
      deltaX: 90,
      timeStamp: 100,
      target: nestedScroller.element as unknown as EventTarget,
    });
    expect(onStep).not.toHaveBeenCalled();
    expect(nestedResult.preventDefault).not.toHaveBeenCalled();

    // Desktop scroll end resets immediately for the next gesture.
    onEnd?.();
    const swipeResult = sidebar.dispatchWheel({ deltaX: -80, timeStamp: 110 });
    expect(onStep).toHaveBeenCalledExactlyOnceWith(-1);
    expect(swipeResult.preventDefault).toHaveBeenCalledTimes(1);

    // Inertia event does not step again.
    sidebar.dispatchWheel({ deltaX: -40, timeStamp: 126 });
    expect(onStep).toHaveBeenCalledTimes(1);

    // Desktop scroll begin starts a fresh gesture without waiting for idle timeout.
    onBegin?.();
    sidebar.dispatchWheel({ deltaX: 80, timeStamp: 140 });
    expect(onStep).toHaveBeenCalledTimes(2);
    expect(onStep).toHaveBeenLastCalledWith(1);

    // Cleanup removes wheel listener and bridge subscriptions.
    detach();
    expect(sidebar.listenerCount("wheel")).toBe(0);
    expect(unsubBegin).toHaveBeenCalledTimes(1);
    expect(unsubEnd).toHaveBeenCalledTimes(1);

    sidebar.dispatchWheel({ deltaX: 80, timeStamp: 500 });
    expect(onStep).toHaveBeenCalledTimes(2);
  });
});
