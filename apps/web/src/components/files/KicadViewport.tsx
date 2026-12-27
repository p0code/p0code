import type { KicadBoard, KicadPoint } from "@t3tools/shared/kicadBoard";
import { MinusIcon, PlusIcon, ScanIcon } from "lucide-react";
import { useGT } from "gt-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";

import { FileSurfaceAction } from "./fileSurfaceChrome";
import {
  BOARD_COLORS,
  fitView,
  panView,
  revealPoint,
  stepCursor,
  toBoard,
  visibleGrid,
  zoomView,
  type BoardView,
  type Size,
} from "./kicadBoardView";

const ZOOM_STEP = 1.25;
const DRAG_THRESHOLD_PX = 4;
const PICK_RADIUS_PX = 5;
const CROSSHAIR_PX = 9;
const WHEEL_LINE_PX = 16;

const ARROWS: Readonly<Record<string, KicadPoint>> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

export interface BoardCursor {
  readonly point: KicadPoint;
  /** How far from `point`, in mm, copper still counts as under it. */
  readonly tolerance: number;
  readonly source: "pointer" | "keyboard";
}

/** A pannable, zoomable board surface in millimetres. It knows nothing about what is drawn in it. */
export function KicadViewport(props: {
  readonly bounds: KicadBoard["bounds"];
  readonly label: string;
  readonly instructions: string;
  readonly grid: number;
  readonly drawing: boolean;
  readonly crosshair: KicadPoint | null;
  readonly onCursorChange: (cursor: BoardCursor | null) => void;
  readonly onActivate: (cursor: BoardCursor) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  // Null follows the board's fit, so resizing the panel keeps an untouched view fitted.
  const [ownView, setOwnView] = useState<BoardView | null>(null);
  const [cursor, setCursor] = useState<KicadPoint | null>(null);
  const pointers = useRef(new Map<number, KicadPoint>());
  const press = useRef({ x: 0, y: 0, dragged: false });
  const gestureScale = useRef(1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas before paint and follows panel resizes
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => setSize({ width: node.clientWidth, height: node.clientHeight });
    update();
    return observeResize(node, update);
  }, []);

  const fit = fitView(props.bounds, size ?? { width: 1, height: 1 });
  const view = ownView ?? fit;
  const step = visibleGrid(props.grid, view.scale);
  const center = { x: (size?.width ?? 0) / 2, y: (size?.height ?? 0) / 2 };
  // Several wheel or pointer events can land before a render, so each builds on the pending view.
  const updateView = (change: (view: BoardView) => BoardView) =>
    setOwnView((current) => change(current ?? fit));

  const cursorAt = (point: KicadPoint, source: BoardCursor["source"]): BoardCursor => ({
    point,
    tolerance: PICK_RADIUS_PX / view.scale,
    source,
  });
  const moveCursor = (next: BoardCursor | null) => {
    setCursor(next?.point ?? null);
    props.onCursorChange(next);
  };
  const pixelOf = (event: { readonly clientX: number; readonly clientY: number }): KicadPoint => {
    const box = ref.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };

  const onWheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1;
    if (event.ctrlKey || event.metaKey) {
      const delta = Math.max(-25, Math.min(25, event.deltaY * unit));
      const pixel = pixelOf(event);
      updateView((current) => zoomView(current, Math.exp(-delta / 100), pixel));
      return;
    }
    const delta = { x: -event.deltaX * unit, y: -event.deltaY * unit };
    updateView((current) => panView(current, delta));
  });
  const onGesture = useEffectEvent((event: Event) => {
    event.preventDefault();
    const scale = (event as Event & { scale?: number }).scale;
    if (typeof scale !== "number" || !(scale > 0)) return;
    const factor = scale / gestureScale.current;
    if (event.type === "gesturechange") {
      updateView((current) => zoomView(current, factor, center));
    }
    gestureScale.current = scale;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React wheel listeners are passive and React has no gesture events, so only native listeners can stop a pinch from zooming the page.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => onWheel(event);
    const gesture = (event: Event) => onGesture(event);
    node.addEventListener("wheel", wheel, { passive: false });
    node.addEventListener("gesturestart", gesture, { passive: false });
    node.addEventListener("gesturechange", gesture, { passive: false });
    return () => {
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("gesturestart", gesture);
      node.removeEventListener("gesturechange", gesture);
    };
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button > 1) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const pixel = pixelOf(event);
    pointers.current.set(event.pointerId, pixel);
    // A middle button or a second finger only ever moves the view.
    press.current = { ...pixel, dragged: event.button === 1 || pointers.current.size > 1 };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const pixel = pixelOf(event);
    const previous = pointers.current.get(event.pointerId);
    if (!previous) {
      moveCursor(cursorAt(toBoard(view, pixel), "pointer"));
      return;
    }
    const other = Array.from(pointers.current).find(([key]) => key !== event.pointerId)?.[1];
    if (other) {
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(pixel.x - other.x, pixel.y - other.y);
      if (before > 0 && after > 0) {
        updateView((current) => zoomView(current, after / before, other));
      }
    } else {
      const { x, y, dragged } = press.current;
      if (!dragged && Math.hypot(pixel.x - x, pixel.y - y) < DRAG_THRESHOLD_PX) return;
      press.current.dragged = true;
      const delta = { x: pixel.x - previous.x, y: pixel.y - previous.y };
      updateView((current) => panView(current, delta));
    }
    pointers.current.set(event.pointerId, pixel);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId) || press.current.dragged) return;
    const next = cursorAt(toBoard(view, pixelOf(event)), "pointer");
    moveCursor(next);
    props.onActivate(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const arrow = ARROWS[event.key];
    const from = cursor ?? toBoard(view, center);
    if (arrow && event.shiftKey) {
      const delta = { x: -arrow.x * center.x * 0.4, y: -arrow.y * center.y * 0.4 };
      updateView((current) => panView(current, delta));
    } else if (arrow) {
      const point = stepCursor(from, step, arrow);
      moveCursor(cursorAt(point, "keyboard"));
      if (size) updateView((current) => revealPoint(current, size, point));
    } else if (event.key === "Enter" || event.key === " ") {
      const next = cursorAt(from, "keyboard");
      moveCursor(next);
      props.onActivate(next);
    } else if (event.key === "+" || event.key === "=") {
      updateView((current) => zoomView(current, ZOOM_STEP, center));
    } else if (event.key === "-") {
      updateView((current) => zoomView(current, 1 / ZOOM_STEP, center));
    } else if (event.key === "0") {
      setOwnView(null);
    } else {
      return;
    }
    event.preventDefault();
  };

  const reach = CROSSHAIR_PX / view.scale;
  const gridId = `${id}-grid`;
  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        ref={ref}
        role="application"
        tabIndex={0}
        data-workspace-focus-default
        data-file-content-focus
        aria-label={props.label}
        aria-describedby={`${id}-instructions`}
        className={cn(
          "min-h-0 min-w-0 flex-1 touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          props.drawing ? "cursor-crosshair" : "cursor-default",
        )}
        style={{ backgroundColor: BOARD_COLORS.background }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={(event) => pointers.current.delete(event.pointerId)}
        onPointerLeave={() => moveCursor(null)}
        onKeyDown={onKeyDown}
      >
        {size && size.width > 0 && size.height > 0 ? (
          <svg
            aria-hidden
            className="pointer-events-none block size-full"
            viewBox={`${view.x} ${view.y} ${size.width / view.scale} ${size.height / view.scale}`}
          >
            {props.drawing ? (
              <>
                <defs>
                  <pattern id={gridId} width={step} height={step} patternUnits="userSpaceOnUse">
                    {[0, step].flatMap((x) =>
                      [0, step].map((y) => (
                        <circle
                          key={`${x}:${y}`}
                          cx={x}
                          cy={y}
                          r={0.75 / view.scale}
                          fill={BOARD_COLORS.overlay}
                          opacity={0.35}
                        />
                      )),
                    )}
                  </pattern>
                </defs>
                <rect
                  x={view.x}
                  y={view.y}
                  width={size.width / view.scale}
                  height={size.height / view.scale}
                  fill={`url(#${gridId})`}
                />
              </>
            ) : null}
            {props.children}
            {props.crosshair ? (
              <path
                d={`M${props.crosshair.x - reach} ${props.crosshair.y}h${reach * 2}M${props.crosshair.x} ${props.crosshair.y - reach}v${reach * 2}`}
                stroke={BOARD_COLORS.overlay}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
        ) : null}
      </div>
      <span id={`${id}-instructions`} className="sr-only">
        {props.instructions}
      </span>
      <div className="absolute right-2 bottom-2 flex items-center rounded-lg border border-border/60 bg-background/90">
        <FileSurfaceAction
          label={gt`Zoom out`}
          onPress={() => updateView((current) => zoomView(current, 1 / ZOOM_STEP, center))}
        >
          <MinusIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction
          label={gt`Zoom in`}
          onPress={() => updateView((current) => zoomView(current, ZOOM_STEP, center))}
        >
          <PlusIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction
          label={gt`Fit board`}
          pressed={ownView === null}
          onPress={() => setOwnView(null)}
        >
          <ScanIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
    </div>
  );
}
