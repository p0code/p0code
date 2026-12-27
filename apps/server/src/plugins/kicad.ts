import { definePlugin, PluginError } from "@t3tools/plugin-api";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { addKicadSegment, createKicadBoard, parseKicadBoard } from "@t3tools/shared/kicadBoard";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const board = Schema.NonEmptyString.check(Schema.isMaxLength(1024 * 1024));
const boardText = Schema.Struct({ board });
const point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const size = Schema.Finite.check(Schema.isBetween({ minimum: 0.01, maximum: 1000 }));
const violation = Schema.Struct({ severity: Schema.String, description: Schema.String });
const report = Schema.fromJsonString(
  Schema.Struct({
    violations: Schema.Array(violation),
    unconnected_items: Schema.Array(violation),
  }),
);
export const kicadActions = {
  create: { input: Schema.Struct({ width: size, height: size }), output: boardText },
  addSegment: {
    input: Schema.Struct({
      board,
      start: point,
      end: point,
      width: size,
      layer: Schema.NonEmptyString,
      net: Schema.String,
    }),
    output: boardText,
  },
  inspect: {
    input: boardText,
    output: Schema.Struct({
      layers: Schema.Array(Schema.String),
      nets: Schema.Array(Schema.String),
      pads: Schema.Int,
      tracks: Schema.Int,
      vias: Schema.Int,
    }),
  },
  drc: {
    input: boardText,
    output: Schema.Struct({ violations: Schema.Array(violation), total: Schema.Int }),
  },
};

const fail = (message: string) => new PluginError({ message });
const isPluginError = Schema.is(PluginError);
const edit = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (e) => fail(e instanceof Error ? e.message : "Could not read this KiCad board."),
  });

const makeKicadActions = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const macCli = "/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli";
  const cli =
    platform === "darwin" && (yield* fs.exists(macCli).pipe(Effect.orElseSucceed(() => false)))
      ? macCli
      : "kicad-cli";
  const lock = yield* Semaphore.make(1);
  // Use fixed filenames in a fresh directory. No client-selected command, flags, or host paths.
  const check = Effect.fn("KiCad.drc")(
    function* ({ board: source }: typeof kicadActions.drc.input.Type) {
      if (!/^\s*\(kicad_pcb\s/.test(source)) return yield* fail("Expected a KiCad PCB file.");
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "p0-kicad-" });
      yield* fs.writeFileString(path.join(cwd, "board.kicad_pcb"), source);
      const code = yield* spawner
        .exitCode(
          ChildProcess.make(
            cli,
            ["pcb", "drc", "--format", "json", "--output", "report.json", "board.kicad_pcb"],
            {
              cwd,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              env: {
                PATH: env.PATH,
                SystemRoot: env.SystemRoot,
                HOME: cwd,
                USERPROFILE: cwd,
                TMPDIR: cwd,
                TEMP: cwd,
                TMP: cwd,
              },
            },
          ),
        )
        .pipe(
          Effect.mapError(() =>
            fail("Install KiCad with kicad-cli on the machine hosting this project."),
          ),
        );
      if (Number(code) !== 0)
        return yield* fail(
          "KiCad could not check the board. Check the file format and KiCad version.",
        );
      const file = path.join(cwd, "report.json");
      if ((yield* fs.stat(file)).size > 16n * 1024n * 1024n)
        return yield* fail("The DRC report exceeds 16 MiB. Open the board in KiCad.");
      const parsed = yield* fs
        .readFileString(file)
        .pipe(Effect.flatMap(Schema.decodeEffect(report)));
      const violations = [...parsed.violations, ...parsed.unconnected_items];
      return { violations: violations.slice(0, 250), total: violations.length };
    },
    Effect.scoped,
    Effect.timeout("45 seconds"),
    Effect.mapError((e) =>
      isPluginError(e)
        ? e
        : fail(e._tag === "TimeoutError" ? "KiCad timed out." : "Could not read the KiCad report."),
    ),
    lock.withPermits(1),
  );
  return {
    create: ({ width, height }: typeof kicadActions.create.input.Type) =>
      edit(() => ({ board: createKicadBoard(width, height) })),
    addSegment: ({ board: source, ...segment }: typeof kicadActions.addSegment.input.Type) =>
      edit(() => ({ board: addKicadSegment(source, segment) })),
    inspect: ({ board: source }: typeof boardText.Type) =>
      edit(() => {
        const parsed = parseKicadBoard(source);
        return {
          layers: parsed.layers,
          nets: parsed.nets,
          pads: parsed.pads.length,
          tracks: parsed.segments.length,
          vias: parsed.vias.length,
        };
      }),
    drc: check,
  };
});
export const kicadPlugin = definePlugin({
  manifest: {
    id: "kicad",
    name: "KiCad PCB",
    version: "1.0.0",
    unofficial: true,
    description:
      "View boards and draw copper tracks in the file sidebar. Run local kicad-cli design checks on a temporary board using default rules.",
    capabilities: ["process:spawn", "agent:instructions"],
    externalServices: [],
    httpRoutes: [],
  },
  actions: kicadActions,
  start: Effect.gen(function* () {
    const actions = yield* makeKicadActions;
    return {
      actions,
      agentInstructions: Effect.succeed(
        "For KiCad boards use p0_code with p0.kicad. Check DRC before saving. Native checks use default rules on a temporary board, without project-specific rules.",
      ),
    };
  }),
});
