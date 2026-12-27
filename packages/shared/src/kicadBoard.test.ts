import { describe, expect, it } from "vite-plus/test";
import { addKicadSegment, createKicadBoard, parseKicadBoard } from "./kicadBoard.ts";

const OUTLINE = `(gr_rect (start 0 0) (end 30 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))`;

const KICAD_8 = `(kicad_pcb (version 20240108) (generator "pcbnew") (generator_version "8.0")
	(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user) (44 "Edge.Cuts" user))
	(net 0 "")
	(net 1 "GND")
	(net 2 "1")
	(net 3 "/A \\"q\\" (x)")
	(footprint "x:R" (layer "F.Cu") (at 10 10 90)
		(pad "1" smd rect (at 2 0 90) (size 1 0.6) (layers "F.Cu" "F.Mask") (net 1 "GND"))
		(pad "2" thru_hole oval (at -2 0 90) (size 2 1) (drill 0.5 (offset 0.5 0)) (layers "*.Cu") (net 3 "/A \\"q\\" (x)"))
	)
	${OUTLINE}
	(segment (start 10 8) (end 15 8) (width 0.25) (layer "F.Cu") (net 1))
	(via (at 15 8) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 2))
	(some_future_block "kept (as is" |AbC+/=|)
)
`;

/** KiCad 10 has no net declarations. Copper refers to nets by quoted name. */
const KICAD_10 = KICAD_8.replace("20240108", "20260206")
  .replace(/\t\(net \d .*\n/g, "")
  .replace(/\(net 1 "GND"\)|\(net 1\)/g, `(net "GND")`)
  .replace(/\(net 2\)/g, `(net "1")`)
  .replace(/\(net 3 /g, "(net ");

const trace = {
  start: { x: 1, y: 1 },
  end: { x: 5.5, y: 1 },
  width: 0.2,
  layer: "B.Cu",
  net: "1",
};

describe("KiCad boards", () => {
  it.each([
    ["8", KICAD_8],
    ["10", KICAD_10],
  ])("reads copper, nets and the outline from KiCad %s", (_, source) => {
    const board = parseKicadBoard(source);
    expect(new Set(board.nets)).toEqual(new Set(["GND", "1", '/A "q" (x)']));
    expect(board.layers).toEqual(["F.Cu", "B.Cu", "F.Mask", "Edge.Cuts"]);
    expect(board.bounds).toEqual({ minX: 0, minY: 0, maxX: 30, maxY: 20 });
    expect(board.edges).toHaveLength(4);
    expect(board.segments).toEqual([
      { start: { x: 10, y: 8 }, end: { x: 15, y: 8 }, width: 0.25, layer: "F.Cu", net: "GND" },
    ]);
    expect(board.vias).toEqual([{ x: 15, y: 8, size: 0.8, drill: 0.4, net: "1" }]);
    expect(board.pads).toMatchObject([
      { x: 10, y: 8, angle: 90, net: "GND", number: "1" },
      { x: 10, y: 11.5, angle: 90, net: '/A "q" (x)', layers: ["F.Cu", "B.Cu"] },
    ]);
  });

  it.each([
    ["by number in KiCad 8", KICAD_8, "(net 2)"],
    ["by name in KiCad 10", KICAD_10, '(net "1")'],
    ["in a file with Windows line endings", KICAD_10.replaceAll("\n", "\r\n"), '(net "1")'],
  ])("adds a trace %s without touching the rest of the file", (_, source, net) => {
    const next = addKicadSegment(source, trace);
    const at = next.lastIndexOf("\t(segment");
    const added = next.slice(at, at + next.length - source.length);
    expect(next.slice(0, at) + next.slice(at + added.length)).toBe(source);
    expect(added).toContain(net);
    expect(/\r\n/.test(added)).toBe(source.includes("\r\n"));
    expect(parseKicadBoard(next).segments.at(-1)).toEqual(trace);
  });

  it("refuses a trace that KiCad would drop or misread", () => {
    const add = (change: Partial<typeof trace>) => () =>
      addKicadSegment(KICAD_8, { ...trace, ...change });
    expect(add({ net: "VCC" })).toThrow('Net "VCC" does not exist');
    expect(add({ layer: "In1.Cu" })).toThrow("not a copper layer");
    expect(add({ layer: "Edge.Cuts" })).toThrow("not a copper layer");
    expect(add({ width: 0 })).toThrow("greater than zero");
    expect(add({ end: { x: Number.NaN, y: 0 } })).toThrow("End X");
    expect(add({ end: { x: 5000, y: 0 } })).toThrow("End X");
    expect(add({ end: trace.start })).toThrow("different points");
  });

  it.each([
    ["empty", "", "empty or truncated"],
    ["truncated", KICAD_8.trimEnd().slice(0, -1), "truncated"],
    ["cut inside a string", KICAD_8.slice(0, KICAD_8.indexOf("kept") + 2), "unterminated string"],
    ["followed by other content", `${KICAD_8})`, "unexpected content"],
    ["another KiCad file", `(kicad_sch (version 20240108))`, "expected (kicad_pcb"],
    ["from KiCad 7", KICAD_8.replace("20240108", "20221018"), "not from KiCad 8, 9 or 10"],
    ["given a bad number", KICAD_8.replace("(size 0.8)", "(size 0.8x)"), "where a number belongs"],
    ["using an undeclared net", KICAD_8.replace("(net 2))", "(net 9))"), "net 9 is not declared"],
  ])("rejects a file that is %s", (_, source, message) => {
    expect(() => parseKicadBoard(source)).toThrow(message);
    expect(() => addKicadSegment(source, trace)).toThrow(message);
  });

  it("creates a blank two-layer board that accepts traces", () => {
    const source = createKicadBoard(50, 40.5);
    const board = parseKicadBoard(source);
    expect(board.bounds).toEqual({ minX: 0, minY: 0, maxX: 50, maxY: 40.5 });
    expect(board.layers.filter((layer) => layer.endsWith(".Cu"))).toEqual(["F.Cu", "B.Cu"]);
    expect(board.nets).toEqual([]);
    expect(parseKicadBoard(addKicadSegment(source, { ...trace, net: "" })).segments).toHaveLength(
      1,
    );
    expect(() => createKicadBoard(0, 10)).toThrow("greater than zero");
  });
});
