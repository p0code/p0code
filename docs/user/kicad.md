# KiCad

Enable **KiCad** in **Settings → Plugins** to let an agent create, inspect, edit and check PCB boards. It works on the board file (`.kicad_pcb`), not schematics or the open KiCad window. The design rule check needs KiCad installed on the machine running the p0code server.

## Ask an agent

Use a local Full access thread in Default mode. For example, “Create a 40 × 30 mm board in `hardware/main.kicad_pcb`, add a 0.25 mm track on F.Cu and run the design rule check.”

Close the board in KiCad first, or save it there and reload it afterward. KiCad does not merge outside changes with unsaved ones. Saving replaces the whole file, so commit a board you care about before the agent edits it.

The agent uses `p0_code` snippets. Create a board, check it and save it:

```js
const { board } = await p0.kicad.create({ width: 40, height: 30 });
const { total, violations } = await p0.kicad.drc({ board });
await p0.kicad.save({ path: "hardware/main.kicad_pcb", board });
return { total, violations: violations.slice(0, 20) };
```

Look at an existing board before editing it. A track must use a layer and net the board already has. A new board has no nets, so pass `net: ""` there:

```js
const { board } = await p0.kicad.load({ path: "hardware/main.kicad_pcb" });
return await p0.kicad.inspect({ board });
```

Add a track and save only if it introduces no new violations:

```js
const path = "hardware/main.kicad_pcb";
const { board } = await p0.kicad.load({ path });
const before = await p0.kicad.drc({ board });
const edited = await p0.kicad.addSegment({
  board,
  start: { x: 10, y: 10 },
  end: { x: 25, y: 10 },
  width: 0.25,
  layer: "F.Cu",
  net: "GND",
});
const after = await p0.kicad.drc({ board: edited.board });
if (after.total <= before.total) await p0.kicad.save({ path, board: edited.board });
return { before: before.total, after: after.total, violations: after.violations.slice(0, 20) };
```

All positions and sizes are in millimeters. Keep the board text inside the snippet and return only a summary, because a snippet can return at most 24 KB.

## Limits

- **Paths** are relative to the thread's working folder. The agent cannot use absolute paths, `~` or links that lead outside that folder.
- **Boards over 1 MiB** cannot be loaded.
- **A snippet that runs the design rule check has 60 seconds**, and each check has 45. If a large board runs out of time, run one check per snippet or run it in KiCad.
- **The check lists up to 250 violations.** `total` counts all of them.
- **The check uses KiCad's default rules.** It does not read the project's `.kicad_pro` settings or `.kicad_dru` custom rules, so a clean result does not replace a check in KiCad before you order the board.
