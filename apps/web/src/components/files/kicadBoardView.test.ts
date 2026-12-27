import { addKicadSegment, createKicadBoard, parseKicadBoard } from "@t3tools/shared/kicadBoard";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_HISTORY,
  pickItem,
  recordEdit,
  recordUndo,
  tracePoint,
  undoSource,
} from "./kicadBoardView";

const source = createKicadBoard(40, 30).replace(
  /\n\)\n$/,
  `
	(net 1 "GND")
	(net 2 "VCC")
	(footprint "R" (layer "F.Cu") (at 10 10 90)
		(pad "1" smd rect (at 0 0 90) (size 4 1) (layers "F.Cu") (net 1 "GND")))
	(via (at 20 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 2))
)
`,
);
const board = parseKicadBoard(source);

describe("pickItem", () => {
  it("follows a pad's rotation and layer", () => {
    expect(pickItem(board, ["F.Cu"], { x: 10, y: 11.8 }, 0)).toMatchObject({ net: "GND" });
    expect(pickItem(board, ["F.Cu"], { x: 11.8, y: 10 }, 0)).toBeNull();
    expect(pickItem(board, ["B.Cu"], { x: 10, y: 10 }, 0)).toBeNull();
    expect(pickItem(board, ["B.Cu"], { x: 20.3, y: 10 }, 0)).toMatchObject({ kind: "via" });
  });
});

describe("tracePoint", () => {
  const start = { x: 10.1, y: 10 };
  const base = { start, grid: 0.5, tolerance: 0.1 };

  it.each([
    ["holds a mostly horizontal move level", { x: 15.2, y: 11 }, { x: 15.1, y: 10 }],
    ["turns a diagonal move to 45 degrees", { x: 13.1, y: 7.4 }, { x: 13.1, y: 7 }],
  ])("%s", (_name, point, expected) => {
    expect(tracePoint({ ...base, point, item: null })).toEqual(expected);
  });

  it("lands on the center of copper off the grid", () => {
    const point = { x: 20.2, y: 10.2 };
    const item = pickItem(board, ["F.Cu"], point, 0.1);
    expect(tracePoint({ ...base, point, item })).toEqual({ x: 20, y: 10 });
  });
});

describe("board history", () => {
  const segment = { end: { x: 5, y: 5 }, width: 0.25, layer: "F.Cu", net: "GND" };
  const first = addKicadSegment(source, { ...segment, start: { x: 1, y: 1 } });
  const second = addKicadSegment(first, { ...segment, start: { x: 2, y: 2 } });
  const history = recordEdit(recordEdit(EMPTY_HISTORY, source, first), first, second);

  it("undoes edits in order back to the original bytes", () => {
    expect(undoSource(history, second)).toBe(first);
    const undone = recordUndo(history);
    expect(undoSource(undone, first)).toBe(source);
    expect(undoSource(recordUndo(undone), source)).toBeNull();
  });

  it("never undoes over someone else's edit", () => {
    const external = second.replace("(thickness 1.6)", "(thickness 0.8)");
    expect(undoSource(history, external)).toBeNull();
    const after = recordEdit(history, external, `${external}\n`);
    expect(after.past).toEqual([external]);
  });
});
