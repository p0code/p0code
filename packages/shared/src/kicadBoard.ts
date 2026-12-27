/**
 * Reads the parts of a KiCad 8, 9 or 10 `.kicad_pcb` file that a board editor draws, and adds
 * traces by inserting text so everything else in the file stays byte for byte the same.
 * All lengths are millimetres with Y pointing down, and angles are KiCad degrees.
 */

export interface KicadPoint {
  readonly x: number;
  readonly y: number;
}

export interface KicadSegment {
  readonly start: KicadPoint;
  readonly end: KicadPoint;
  readonly width: number;
  readonly layer: string;
  /** Empty when the copper has no net. */
  readonly net: string;
}

interface KicadPad {
  /** Centre of the copper, which differs from the pad's hole when the pad has a drill offset. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Absolute angle: it already includes the footprint's rotation. */
  readonly angle: number;
  readonly shape: string;
  readonly net: string;
  /** Wildcards such as `*.Cu` are expanded to the board's own layers. */
  readonly layers: readonly string[];
  readonly number: string;
}

interface KicadVia {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  /** 0 when the file leaves the drill to the net class. */
  readonly drill: number;
  readonly net: string;
}

interface KicadEdge {
  readonly start: KicadPoint;
  readonly end: KicadPoint;
  /** Present when the edge is an arc through this point. */
  readonly mid?: KicadPoint;
}

export interface KicadBoard {
  /** Covers the outline and all copper. All zero for an empty board. */
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly layers: readonly string[];
  readonly nets: readonly string[];
  /** Straight traces. Arc traces appear as a run of short chords. */
  readonly segments: readonly KicadSegment[];
  readonly pads: readonly KicadPad[];
  readonly vias: readonly KicadVia[];
  readonly edges: readonly KicadEdge[];
}

const KICAD_8_FORMAT = 20240108;
const KICAD_10_FORMAT = 20260206;
/** KiCad stores coordinates as 32-bit nanometres. */
const MAX_COORDINATE = 2147;
const EDGE_LAYER = "Edge.Cuts";

interface Atom {
  readonly text: string;
  readonly quoted: boolean;
}

interface List {
  readonly items: (Atom | List)[];
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t" };

function fail(message: string): never {
  throw new Error(`Invalid KiCad board: ${message}`);
}

function isLineStart(source: string, index: number): boolean {
  return index === 0 || source[index - 1] === "\n";
}

/** Returns the root list and the index of its closing parenthesis. */
function parseSource(source: string): { root: List; close: number } {
  // The first alternative is a comment line, which KiCad skips.
  const token = /^[ \t]*#.*|[()"]|[^\s()"]+/gm;
  const open: List[] = [];
  let root: List | undefined;
  let close = -1;

  for (let match = token.exec(source); match; match = token.exec(source)) {
    const text = match[0];
    if (/^[ \t]*#/.test(text) && isLineStart(source, match.index)) continue;
    const parent = open.at(-1);
    if (text === "(") {
      if (!parent && root) fail("unexpected content after the board");
      const list: List = { items: [] };
      parent?.items.push(list);
      root ??= list;
      open.push(list);
    } else if (!parent) {
      fail(root ? "unexpected content after the board" : "expected (kicad_pcb ...)");
    } else if (text === ")") {
      open.pop();
      close = match.index;
    } else if (text === '"') {
      const start = token.lastIndex;
      let end = start;
      while (source[end] !== '"') {
        if (end >= source.length || source[end] === "\n") fail("unterminated string");
        end += source[end] === "\\" ? 2 : 1;
      }
      const value = source
        .slice(start, end)
        .replace(/\\(.)/g, (_, char: string) => ESCAPES[char] ?? char);
      parent.items.push({ text: value, quoted: true });
      token.lastIndex = end + 1;
    } else {
      parent.items.push({ text, quoted: false });
    }
  }

  if (!root || open.length > 0) fail("the file is empty or truncated");
  return { root, close };
}

function isList(item: Atom | List | undefined): item is List {
  return item !== undefined && "items" in item;
}

function head(list: List): string {
  const first = list.items[0];
  return first && !isList(first) ? first.text : "";
}

function children(list: List, ...names: readonly string[]): List[] {
  return list.items.filter(isList).filter((item) => names.includes(head(item)));
}

function child(list: List, name: string): List | undefined {
  return list.items.find((item): item is List => isList(item) && head(item) === name);
}

function requireChild(list: List, name: string): List {
  return child(list, name) ?? fail(`(${head(list)}) has no (${name})`);
}

function atom(list: List, index: number): Atom {
  const item = list.items[index];
  if (!item || isList(item)) fail(`(${head(list)}) is missing a value`);
  return item;
}

function number(list: List, index = 1): number {
  const { text, quoted } = atom(list, index);
  if (quoted || !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) {
    fail(`(${head(list)}) has "${text}" where a number belongs`);
  }
  return Number(text);
}

function positive(list: List, index = 1): number {
  const value = number(list, index);
  return value > 0 ? value : fail(`(${head(list)}) must be greater than zero`);
}

function point(list: List): KicadPoint {
  return { x: number(list, 1), y: number(list, 2) };
}

/** Rounds to KiCad's nanometre grid, and turns -0 into 0. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

/** Rotates by a KiCad angle (counterclockwise on screen, with Y down), then moves by `origin`. */
function place(local: KicadPoint, degrees: number, origin: KicadPoint): KicadPoint {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    x: round(origin.x + local.x * cos + local.y * sin),
    y: round(origin.y - local.x * sin + local.y * cos),
  };
}

/** Points along the arc from start to end through mid, at most `step` radians apart. */
function arcPoints(
  start: KicadPoint,
  mid: KicadPoint,
  end: KicadPoint,
  step = Math.PI / 36,
): KicadPoint[] {
  const bx = mid.x - start.x;
  const by = mid.y - start.y;
  const cx = end.x - start.x;
  const cy = end.y - start.y;
  const cross = 2 * (bx * cy - by * cx);
  if (Math.abs(cross) < 1e-9) return [start, end];

  const b = bx * bx + by * by;
  const c = cx * cx + cy * cy;
  const center = {
    x: start.x + (cy * b - by * c) / cross,
    y: start.y + (bx * c - cx * b) / cross,
  };
  const radius = Math.hypot(start.x - center.x, start.y - center.y);
  const from = Math.atan2(start.y - center.y, start.x - center.x);
  const to = Math.atan2(end.y - center.y, end.x - center.x);
  const turn = 2 * Math.PI;
  const forward = (((to - from) % turn) + turn) % turn;
  const sweep = cross > 0 ? forward : forward - turn;
  const count = Math.max(1, Math.ceil(Math.abs(sweep) / step));
  return Array.from({ length: count + 1 }, (_, index) => {
    if (index === 0) return start;
    if (index === count) return end;
    const angle = from + (sweep * index) / count;
    return {
      x: round(center.x + radius * Math.cos(angle)),
      y: round(center.y + radius * Math.sin(angle)),
    };
  });
}

function lines(points: readonly KicadPoint[]): KicadEdge[] {
  return points.slice(1).map((end, index) => ({ start: points[index]!, end }));
}

function rectEdges(shape: List): KicadEdge[] {
  const a = point(requireChild(shape, "start"));
  const b = point(requireChild(shape, "end"));
  const left = Math.min(a.x, b.x);
  const right = Math.max(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const bottom = Math.max(a.y, b.y);
  const radiusNode = child(shape, "radius");
  const radius = radiusNode ? number(radiusNode) : 0;
  if (radius <= 0) {
    return lines([
      { x: left, y: top },
      { x: right, y: top },
      { x: right, y: bottom },
      { x: left, y: bottom },
      { x: left, y: top },
    ]);
  }
  const inset = radius * (1 - Math.SQRT1_2);
  const corners: KicadEdge[] = [
    {
      start: { x: left, y: top + radius },
      mid: { x: left + inset, y: top + inset },
      end: { x: left + radius, y: top },
    },
    {
      start: { x: right - radius, y: top },
      mid: { x: right - inset, y: top + inset },
      end: { x: right, y: top + radius },
    },
    {
      start: { x: right, y: bottom - radius },
      mid: { x: right - inset, y: bottom - inset },
      end: { x: right - radius, y: bottom },
    },
    {
      start: { x: left + radius, y: bottom },
      mid: { x: left + inset, y: bottom - inset },
      end: { x: left, y: bottom - radius },
    },
  ];
  return corners.flatMap((corner, index) => [
    corner,
    { start: corner.end, end: corners[(index + 1) % corners.length]!.start },
  ]);
}

function polygonEdges(shape: List): KicadEdge[] {
  const edges: KicadEdge[] = [];
  let first: KicadPoint | undefined;
  let last: KicadPoint | undefined;
  const lineTo = (end: KicadPoint) => {
    if (last && (last.x !== end.x || last.y !== end.y)) edges.push({ start: last, end });
    first ??= end;
    last = end;
  };
  for (const item of children(requireChild(shape, "pts"), "xy", "arc")) {
    if (head(item) === "xy") {
      lineTo(point(item));
      continue;
    }
    const arc = arcEdge(item);
    lineTo(arc.start);
    edges.push(arc);
    last = arc.end;
  }
  if (first) lineTo(first);
  return edges;
}

function curveEdges(shape: List): KicadEdge[] {
  const [a, b, c, d] = children(requireChild(shape, "pts"), "xy").map(point);
  if (!a || !b || !c || !d) fail("a curve needs four points");
  const steps = 32;
  const at = (t: number, axis: "x" | "y") => {
    const u = 1 - t;
    return round(
      u * u * u * a[axis] + 3 * u * u * t * b[axis] + 3 * u * t * t * c[axis] + t * t * t * d[axis],
    );
  };
  return lines(
    Array.from({ length: steps + 1 }, (_, index) => ({
      x: at(index / steps, "x"),
      y: at(index / steps, "y"),
    })),
  );
}

function arcEdge(shape: List): Required<KicadEdge> {
  return {
    start: point(requireChild(shape, "start")),
    mid: point(requireChild(shape, "mid")),
    end: point(requireChild(shape, "end")),
  };
}

/** Edges of a graphic on the outline layer, in the coordinates of whatever contains it. */
function shapeEdges(shape: List): KicadEdge[] {
  const layer = child(shape, "layer");
  if (!layer || atom(layer, 1).text !== EDGE_LAYER) return [];
  switch (head(shape).slice(3)) {
    case "line":
      return lines([point(requireChild(shape, "start")), point(requireChild(shape, "end"))]);
    case "arc":
      return [arcEdge(shape)];
    case "rect":
      return rectEdges(shape);
    case "circle": {
      const { x, y } = point(requireChild(shape, "center"));
      const end = point(requireChild(shape, "end"));
      const radius = round(Math.hypot(end.x - x, end.y - y));
      const left = { x: x - radius, y };
      const right = { x: x + radius, y };
      return [
        { start: left, mid: { x, y: y - radius }, end: right },
        { start: right, mid: { x, y: y + radius }, end: left },
      ];
    }
    case "poly":
      return polygonEdges(shape);
    case "curve":
      return curveEdges(shape);
    default:
      return [];
  }
}

const SHAPES = ["line", "arc", "rect", "circle", "poly", "curve"];
const BOARD_SHAPES = SHAPES.map((shape) => `gr_${shape}`);
const FOOTPRINT_SHAPES = SHAPES.map((shape) => `fp_${shape}`);

interface BoardSource {
  readonly board: KicadBoard;
  readonly close: number;
  /** Net numbers by name, for files that declare them. KiCad 10 files refer to nets by name. */
  readonly netCodes: ReadonlyMap<string, string>;
}

function expandLayers(list: List, boardLayers: readonly string[]): string[] {
  const names = list.items.slice(1).flatMap((_, index) => {
    const name = atom(list, index + 1).text;
    if (name.startsWith("*.")) {
      return boardLayers.filter((layer) => layer.endsWith(name.slice(1)));
    }
    return name.startsWith("F&B.") ? [`F.${name.slice(4)}`, `B.${name.slice(4)}`] : [name];
  });
  return [...new Set(names)];
}

function computeBounds(
  segments: readonly KicadSegment[],
  pads: readonly KicadPad[],
  vias: readonly KicadVia[],
  edges: readonly KicadEdge[],
): KicadBoard["bounds"] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = ({ x, y }: KicadPoint, halfWidth = 0, halfHeight = halfWidth) => {
    minX = Math.min(minX, x - halfWidth);
    minY = Math.min(minY, y - halfHeight);
    maxX = Math.max(maxX, x + halfWidth);
    maxY = Math.max(maxY, y + halfHeight);
  };
  for (const { start, mid, end } of edges) {
    for (const item of mid ? arcPoints(start, mid, end) : [start, end]) include(item);
  }
  for (const segment of segments) {
    include(segment.start, segment.width / 2);
    include(segment.end, segment.width / 2);
  }
  for (const via of vias) include(via, via.size / 2);
  for (const pad of pads) {
    const radians = (pad.angle * Math.PI) / 180;
    const cos = Math.abs(Math.cos(radians)) / 2;
    const sin = Math.abs(Math.sin(radians)) / 2;
    include(pad, pad.width * cos + pad.height * sin, pad.width * sin + pad.height * cos);
  }
  if (minX === Infinity) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX: round(minX), minY: round(minY), maxX: round(maxX), maxY: round(maxY) };
}

function readBoard(source: string): BoardSource {
  const { root, close } = parseSource(source);
  if (head(root) !== "kicad_pcb") fail("expected (kicad_pcb ...)");
  const version = number(requireChild(root, "version"));
  if (version < KICAD_8_FORMAT || version > KICAD_10_FORMAT) {
    fail(`file format ${version} is not from KiCad 8, 9 or 10`);
  }

  const layers = requireChild(root, "layers")
    .items.filter(isList)
    .map((layer) => atom(layer, 1).text);

  const nets = new Set<string>();
  const netNames = new Map<string, string>();
  const netCodes = new Map<string, string>();
  for (const declaration of children(root, "net")) {
    const code = String(number(declaration));
    const name = atom(declaration, 2).text;
    netNames.set(code, name);
    netCodes.set(name, code);
    if (name) nets.add(name);
  }
  // KiCad reads a bare number as a declared net's number and anything else as the net's name, so
  // a net named "1" is told apart from net number 1 by its quotes.
  const netOf = (item: List): string => {
    const net = child(item, "net");
    if (!net) return "";
    const { text, quoted } = atom(net, 1);
    const byName = quoted || !/^\d+$/.test(text);
    const name = byName ? text : netNames.get(text);
    if (name === undefined) {
      return text === "0" ? "" : fail(`net ${text} is not declared`);
    }
    if (name) nets.add(name);
    return name;
  };

  const segments: KicadSegment[] = [];
  const pads: KicadPad[] = [];
  const vias: KicadVia[] = [];
  const edges: KicadEdge[] = [];

  for (const item of children(root, "segment", "arc")) {
    const track = {
      width: positive(requireChild(item, "width")),
      layer: atom(requireChild(item, "layer"), 1).text,
      net: netOf(item),
    };
    const start = point(requireChild(item, "start"));
    const end = point(requireChild(item, "end"));
    const path =
      head(item) === "arc"
        ? arcPoints(start, point(requireChild(item, "mid")), end, Math.PI / 18)
        : [start, end];
    for (const line of lines(path)) segments.push({ ...line, ...track });
  }

  for (const item of children(root, "via")) {
    const drill = child(item, "drill");
    vias.push({
      ...point(requireChild(item, "at")),
      size: positive(requireChild(item, "size")),
      drill: drill ? number(drill) : 0,
      net: netOf(item),
    });
  }

  for (const item of children(root, "zone", ...BOARD_SHAPES)) netOf(item);
  for (const item of children(root, ...BOARD_SHAPES)) edges.push(...shapeEdges(item));

  for (const footprint of children(root, "footprint")) {
    const at = requireChild(footprint, "at");
    const origin = point(at);
    const rotation = at.items.length > 3 ? number(at, 3) : 0;

    for (const pad of children(footprint, "pad")) {
      const padAt = requireChild(pad, "at");
      const size = requireChild(pad, "size");
      const angle = padAt.items.length > 3 ? number(padAt, 3) : 0;
      const drill = child(pad, "drill");
      const offset = drill && child(drill, "offset");
      const anchor = place(point(padAt), rotation, origin);
      pads.push({
        ...(offset ? place(point(offset), angle, anchor) : anchor),
        // KiCad also raises zero-sized pads to 1 µm.
        width: Math.max(number(size, 1), 0.001),
        height: Math.max(number(size, 2), 0.001),
        angle,
        shape: atom(pad, 3).text,
        net: netOf(pad),
        layers: expandLayers(requireChild(pad, "layers"), layers),
        number: atom(pad, 1).text,
      });
    }
    for (const edge of children(footprint, ...FOOTPRINT_SHAPES).flatMap(shapeEdges)) {
      edges.push({
        start: place(edge.start, rotation, origin),
        end: place(edge.end, rotation, origin),
        ...(edge.mid ? { mid: place(edge.mid, rotation, origin) } : {}),
      });
    }
  }

  return {
    board: {
      bounds: computeBounds(segments, pads, vias, edges),
      layers,
      nets: [...nets],
      segments,
      pads,
      vias,
      edges,
    },
    close,
    netCodes,
  };
}

/** Throws when the source is malformed, truncated, or not a KiCad 8, 9 or 10 board. */
export function parseKicadBoard(source: string): KicadBoard {
  return readBoard(source).board;
}

function formatMillimetres(value: number, label: string): string {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_COORDINATE) {
    throw new RangeError(`${label} must be a number within ±${MAX_COORDINATE} mm`);
  }
  // Not String(), which writes one nanometre as 1e-6.
  return round(value)
    .toFixed(6)
    .replace(/\.?0+$/, "");
}

function quote(text: string): string {
  const escaped = text.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r");
  return `"${escaped}"`;
}

/**
 * Returns the source with one more trace. The layer must be one of the board's copper layers and
 * the net must already exist; an empty net adds a trace that belongs to none. The new trace has no
 * UUID, which KiCad assigns when it opens the file.
 */
export function addKicadSegment(source: string, segment: KicadSegment): string {
  const { board, close, netCodes } = readBoard(source);
  const { layer, net } = segment;
  if (!layer.endsWith(".Cu") || !board.layers.includes(layer)) {
    throw new Error(`"${layer}" is not a copper layer on this board`);
  }
  if (net && !board.nets.includes(net)) {
    throw new Error(`Net "${net}" does not exist on this board`);
  }
  const start = `${formatMillimetres(segment.start.x, "Start X")} ${formatMillimetres(segment.start.y, "Start Y")}`;
  const end = `${formatMillimetres(segment.end.x, "End X")} ${formatMillimetres(segment.end.y, "End Y")}`;
  const width = formatMillimetres(segment.width, "Trace width");
  if (Number(width) <= 0) throw new RangeError("Trace width must be greater than zero");
  if (start === end) throw new Error("A trace must start and end at different points");

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const fields = [
    `(start ${start})`,
    `(end ${end})`,
    `(width ${width})`,
    `(layer ${quote(layer)})`,
    ...(net ? [`(net ${netCodes.get(net) ?? quote(net)})`] : []),
  ];
  const text = ["\t(segment", ...fields.map((field) => `\t\t${field}`), "\t)", ""].join(eol);
  const before = source.slice(0, close);
  return `${before}${before.endsWith("\n") ? "" : eol}${text}${source.slice(close)}`;
}

/**
 * A blank two-layer board with its top-left corner at 0,0. It uses the KiCad 8 format so that
 * KiCad 8, 9 and 10 can all open it.
 */
export function createKicadBoard(width: number, height: number): string {
  const right = formatMillimetres(width, "Board width");
  const bottom = formatMillimetres(height, "Board height");
  if (Number(right) <= 0 || Number(bottom) <= 0) {
    throw new RangeError("Board width and height must be greater than zero");
  }
  return `(kicad_pcb
	(version ${KICAD_8_FORMAT})
	(generator "p0code")
	(generator_version "8.0")
	(general
		(thickness 1.6)
		(legacy_teardrops no)
	)
	(paper "A4")
	(layers
		(0 "F.Cu" signal)
		(31 "B.Cu" signal)
		(32 "B.Adhes" user "B.Adhesive")
		(33 "F.Adhes" user "F.Adhesive")
		(34 "B.Paste" user)
		(35 "F.Paste" user)
		(36 "B.SilkS" user "B.Silkscreen")
		(37 "F.SilkS" user "F.Silkscreen")
		(38 "B.Mask" user)
		(39 "F.Mask" user)
		(40 "Dwgs.User" user "User.Drawings")
		(41 "Cmts.User" user "User.Comments")
		(42 "Eco1.User" user "User.Eco1")
		(43 "Eco2.User" user "User.Eco2")
		(44 "Edge.Cuts" user)
		(45 "Margin" user)
		(46 "B.CrtYd" user "B.Courtyard")
		(47 "F.CrtYd" user "F.Courtyard")
		(48 "B.Fab" user)
		(49 "F.Fab" user)
	)
	(setup
		(pad_to_mask_clearance 0)
	)
	(net 0 "")
	(gr_rect
		(start 0 0)
		(end ${right} ${bottom})
		(stroke
			(width 0.05)
			(type default)
		)
		(fill none)
		(layer "Edge.Cuts")
	)
)
`;
}
