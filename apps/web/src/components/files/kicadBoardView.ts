import type { KicadBoard, KicadPoint as Point, KicadSegment } from "@t3tools/shared/kicadBoard";

type Pad = KicadBoard["pads"][number];
type Via = KicadBoard["vias"][number];
type Edge = KicadBoard["edges"][number];
type Bounds = KicadBoard["bounds"];

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** `x` and `y` are the board millimetres at the canvas' top left; `scale` is pixels per mm. */
export interface BoardView extends Point {
  readonly scale: number;
}

export type BoardItem =
  | { readonly kind: "pad"; readonly net: string; readonly pad: Pad }
  | { readonly kind: "via"; readonly net: string; readonly via: Via }
  | { readonly kind: "track"; readonly net: string; readonly track: KicadSegment };

export const BOARD_COLORS = {
  background: "#001023",
  edge: "#d0d2cd",
  through: "#e3b72e",
  overlay: "#ffffff",
} as const;

// KiCad's own default copper colors, so a board looks the same here as in its editor.
const OUTER_LAYER_COLORS: Readonly<Record<string, string>> = {
  "F.Cu": "#c83434",
  "B.Cu": "#4d7fc4",
};
const INNER_LAYER_COLORS = [
  "#7fc87f",
  "#ce7d2c",
  "#4fcbcb",
  "#db628b",
  "#a7a5c6",
  "#28ccd9",
  "#e8b2a7",
  "#f2eda1",
] as const;

const MIN_SCALE = 0.2;
const MAX_SCALE = 500;
const FIT_MARGIN_PX = 24;
const DEFAULT_TRACE_WIDTH = 0.25;

const roundMm = (value: number) => Math.round(value * 1e6) / 1e6;
const snap = (value: number, grid: number) => roundMm(Math.round(value / grid) * grid);
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const samePoint = (a: Point, b: Point) => distance(a, b) < 1e-6;

export function copperLayers(board: KicadBoard): ReadonlyArray<string> {
  return board.layers.filter((layer) => layer.endsWith(".Cu"));
}

export function layerColor(layer: string): string {
  const outer = OUTER_LAYER_COLORS[layer];
  if (outer) return outer;
  const inner = Number(/^In(\d+)\.Cu$/.exec(layer)?.[1] ?? 1);
  return INNER_LAYER_COLORS[(inner - 1) % INNER_LAYER_COLORS.length]!;
}

function isThroughPad(pad: Pad): boolean {
  return pad.layers.includes("F.Cu") && pad.layers.includes("B.Cu");
}

/** The width used most on the board is the likeliest one for the next trace. */
export function preferredTraceWidth(board: KicadBoard): number {
  const counts = new Map<number, number>();
  for (const { width } of board.segments) counts.set(width, (counts.get(width) ?? 0) + 1);
  let best = DEFAULT_TRACE_WIDTH;
  for (const [width, count] of counts) if (count > (counts.get(best) ?? 0)) best = width;
  return best;
}

export function fitView(bounds: Bounds, size: Size): BoardView {
  const { minX, minY, maxX, maxY } = bounds;
  const scale = clampScale(
    Math.min(
      Math.max(1, size.width - FIT_MARGIN_PX * 2) / Math.max(1, maxX - minX),
      Math.max(1, size.height - FIT_MARGIN_PX * 2) / Math.max(1, maxY - minY),
    ),
  );
  return {
    x: (minX + maxX) / 2 - size.width / scale / 2,
    y: (minY + maxY) / 2 - size.height / scale / 2,
    scale,
  };
}

function clampScale(scale: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale));
}

export function toBoard(view: BoardView, pixel: Point): Point {
  return { x: view.x + pixel.x / view.scale, y: view.y + pixel.y / view.scale };
}

/** Zooms while the board point under `pixel` stays put. */
export function zoomView(view: BoardView, factor: number, pixel: Point): BoardView {
  const scale = clampScale(view.scale * factor);
  const anchor = toBoard(view, pixel);
  return { x: anchor.x - pixel.x / scale, y: anchor.y - pixel.y / scale, scale };
}

export function panView(view: BoardView, delta: Point): BoardView {
  return { ...view, x: view.x - delta.x / view.scale, y: view.y - delta.y / view.scale };
}

/** Recenters only when a keyboard-moved cursor has left the canvas. */
export function revealPoint(view: BoardView, size: Size, point: Point): BoardView {
  const width = size.width / view.scale;
  const height = size.height / view.scale;
  const visible =
    point.x >= view.x &&
    point.x <= view.x + width &&
    point.y >= view.y &&
    point.y <= view.y + height;
  return visible ? view : { ...view, x: point.x - width / 2, y: point.y - height / 2 };
}

/** The grid, doubled until its steps are far enough apart to see and to move by. */
export function visibleGrid(grid: number, scale: number): number {
  let step = grid;
  while (step * scale < 8) step *= 2;
  return step;
}

export function stepCursor(cursor: Point, step: number, direction: Point): Point {
  return {
    x: direction.x === 0 ? cursor.x : snap(cursor.x + direction.x * step, step),
    y: direction.y === 0 ? cursor.y : snap(cursor.y + direction.y * step, step),
  };
}

function roundedRectPath(
  center: Point,
  width: number,
  height: number,
  radius: number,
  degrees: number,
): string {
  const w = width / 2;
  const h = height / 2;
  const r = Math.min(radius, w, h);
  const angle = (degrees * Math.PI) / 180;
  // KiCad angles turn counterclockwise on a board whose y axis points down.
  const at = (x: number, y: number) =>
    `${roundMm(center.x + x * Math.cos(angle) + y * Math.sin(angle))} ${roundMm(center.y - x * Math.sin(angle) + y * Math.cos(angle))}`;
  const corner = (x: number, y: number) => (r > 0 ? `A${r} ${r} 0 0 1 ${at(x, y)}` : "");
  return `M${at(r - w, -h)}L${at(w - r, -h)}${corner(w, r - h)}L${at(w, h - r)}${corner(w - r, h)}L${at(r - w, h)}${corner(-w, h - r)}L${at(-w, r - h)}${corner(r - w, -h)}Z`;
}

function padPath(pad: Pad): string {
  const short = Math.min(pad.width, pad.height);
  const radius =
    pad.shape === "circle" || pad.shape === "oval"
      ? short / 2
      : pad.shape === "roundrect"
        ? short / 4
        : 0;
  return roundedRectPath(pad, pad.width, pad.height, radius, pad.angle);
}

const circlePath = (center: Point, diameter: number) =>
  roundedRectPath(center, diameter, diameter, diameter / 2, 0);

function trackOutline({ start, end, width }: KicadSegment): string {
  return roundedRectPath(
    { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
    distance(start, end) + width,
    width,
    width / 2,
    (-Math.atan2(end.y - start.y, end.x - start.x) * 180) / Math.PI,
  );
}

export function itemOutline(item: BoardItem): string {
  if (item.kind === "pad") return padPath(item.pad);
  if (item.kind === "via") return circlePath(item.via, item.via.size);
  return trackOutline(item.track);
}

export interface CopperPaths {
  readonly tracks: ReadonlyArray<{ readonly width: number; readonly d: string }>;
  readonly pads: string;
}

/** One path per track width keeps a board of thousands of tracks to a handful of SVG nodes. */
export function layerPaths(board: KicadBoard, layer: string, net: string | null): CopperPaths {
  const tracks = new Map<number, string[]>();
  for (const track of board.segments) {
    if (track.layer !== layer || (net !== null && track.net !== net)) continue;
    const line = `M${track.start.x} ${track.start.y}L${track.end.x} ${track.end.y}`;
    const lines = tracks.get(track.width);
    if (lines) lines.push(line);
    else tracks.set(track.width, [line]);
  }
  return {
    tracks: Array.from(tracks, ([width, lines]) => ({ width, d: lines.join("") })),
    pads: board.pads
      .filter(
        (pad) =>
          !isThroughPad(pad) && pad.layers.includes(layer) && (net === null || pad.net === net),
      )
      .map(padPath)
      .join(""),
  };
}

export function throughPaths(board: KicadBoard, net: string | null) {
  const vias = board.vias.filter((via) => net === null || via.net === net);
  return {
    copper: [
      ...board.pads
        .filter((pad) => isThroughPad(pad) && (net === null || pad.net === net))
        .map(padPath),
      ...vias.map((via) => circlePath(via, via.size)),
    ].join(""),
    drills: vias
      .filter((via) => via.drill > 0)
      .map((via) => circlePath(via, via.drill))
      .join(""),
  };
}

export function edgePath({ start, mid, end }: Edge): string {
  const from = `M${start.x} ${start.y}`;
  const line = `${from}L${end.x} ${end.y}`;
  if (!mid) return line;
  const cross = (mid.x - start.x) * (end.y - start.y) - (mid.y - start.y) * (end.x - start.x);
  if (Math.abs(cross) < 1e-9) return line;
  const chord = distance(start, end);
  const radius = (distance(start, mid) * distance(mid, end) * chord) / (2 * Math.abs(cross));
  // The arc is the larger one when the angle at `mid` is acute.
  const acute =
    (start.x - mid.x) * (end.x - mid.x) + (start.y - mid.y) * (end.y - mid.y) > 0 ? 1 : 0;
  return `${from}A${radius} ${radius} 0 ${acute} ${cross > 0 ? 1 : 0} ${end.x} ${end.y}`;
}

function closestOnTrack({ start, end }: KicadSegment, point: Point): Point {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = dx * dx + dy * dy;
  const t =
    length === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / length));
  return { x: roundMm(start.x + t * dx), y: roundMm(start.y + t * dy) };
}

function padContains(pad: Pad, point: Point, tolerance: number): boolean {
  const angle = (pad.angle * Math.PI) / 180;
  const dx = point.x - pad.x;
  const dy = point.y - pad.y;
  return (
    Math.abs(dx * Math.cos(angle) - dy * Math.sin(angle)) <= pad.width / 2 + tolerance &&
    Math.abs(dx * Math.sin(angle) + dy * Math.cos(angle)) <= pad.height / 2 + tolerance
  );
}

/** The copper under `point`: vias, then pads, then tracks, on the first of `layers` that has any. */
export function pickItem(
  board: KicadBoard,
  layers: ReadonlyArray<string>,
  point: Point,
  tolerance: number,
): BoardItem | null {
  if (layers.length === 0) return null;
  const via = board.vias.find((entry) => distance(entry, point) <= entry.size / 2 + tolerance);
  if (via) return { kind: "via", net: via.net, via };
  for (const layer of layers) {
    const pad = board.pads.find(
      (entry) => entry.layers.includes(layer) && padContains(entry, point, tolerance),
    );
    if (pad) return { kind: "pad", net: pad.net, pad };
  }
  for (const layer of layers) {
    const track = board.segments.find(
      (entry) =>
        entry.layer === layer &&
        distance(closestOnTrack(entry, point), point) <= entry.width / 2 + tolerance,
    );
    if (track) return { kind: "track", net: track.net, track };
  }
  return null;
}

function anchorOn(item: BoardItem, point: Point, tolerance: number): Point {
  if (item.kind === "pad") return { x: item.pad.x, y: item.pad.y };
  if (item.kind === "via") return { x: item.via.x, y: item.via.y };
  const { start, end, width } = item.track;
  const reach = width / 2 + tolerance;
  if (distance(start, point) <= reach) return start;
  if (distance(end, point) <= reach) return end;
  return closestOnTrack(item.track, point);
}

/**
 * Where a trace point lands: on the copper under it, otherwise on the grid, held to 45° steps
 * from `start`.
 */
export function tracePoint(input: {
  readonly start: Point | null;
  readonly point: Point;
  readonly item: BoardItem | null;
  readonly grid: number;
  readonly tolerance: number;
}): Point {
  const { start, point, item, grid, tolerance } = input;
  if (item) return anchorOn(item, point, tolerance);
  if (!start) return { x: snap(point.x, grid), y: snap(point.y, grid) };
  const dx = snap(point.x - start.x, grid);
  const dy = snap(point.y - start.y, grid);
  const long = Math.max(Math.abs(dx), Math.abs(dy));
  return {
    x: roundMm(start.x + (Math.abs(dy) > 2 * Math.abs(dx) ? 0 : Math.sign(dx) * long)),
    y: roundMm(start.y + (Math.abs(dx) > 2 * Math.abs(dy) ? 0 : Math.sign(dy) * long)),
  };
}

const MAX_UNDO = 50;

export interface BoardHistory {
  /** Sources before each edit, oldest first. */
  readonly past: ReadonlyArray<string>;
  /** The source the last edit or undo left behind. */
  readonly head: string | null;
}

export const EMPTY_HISTORY: BoardHistory = { past: [], head: null };

export function recordEdit(history: BoardHistory, before: string, after: string): BoardHistory {
  const past = history.head === before ? history.past : [];
  return { past: [...past, before].slice(-MAX_UNDO), head: after };
}

/** Null once an agent or another editor changed the file, since undoing would discard their edit. */
export function undoSource(history: BoardHistory, current: string): string | null {
  return history.head === current ? (history.past.at(-1) ?? null) : null;
}

export function recordUndo(history: BoardHistory): BoardHistory {
  return { past: history.past.slice(0, -1), head: history.past.at(-1) ?? null };
}
