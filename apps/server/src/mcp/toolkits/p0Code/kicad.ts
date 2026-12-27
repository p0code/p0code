import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { kicadActions } from "../../../plugins/kicad.ts";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { WorkspaceFileSystem } from "../../../workspace/WorkspaceFileSystem.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { method, P0ApiError } from "./api.ts";

const NAMESPACE = "kicad";

const failure = (error: { readonly message: string }) => new P0ApiError({ detail: error.message });

const localCaller = Effect.gen(function* () {
  const { caller, scope } = yield* loadCaller().pipe(
    Effect.tap(assertLiveCaller),
    Effect.tap((c) => assertFullAccess(c, "KiCad requires Full access and Default mode.")),
    Effect.mapError(failure),
  );
  if (
    !caller ||
    scope.client ||
    caller.linkOrigin ||
    (scope.runtimeModeCeiling ?? "full-access") !== "full-access"
  )
    return yield* new P0ApiError({
      detail: "KiCad requires a local thread permitted Full access.",
    });
  return caller;
});

const action = <I extends Schema.Codec<unknown, unknown>, O extends Schema.Codec<unknown, unknown>>(
  name: keyof typeof kicadActions,
  schemas: { readonly input: I; readonly output: O },
  doc: string,
) => {
  const decode = Schema.decodeUnknownEffect(schemas.output);
  return method(NAMESPACE, {
    name,
    doc,
    input: schemas.input,
    output: schemas.output,
    run: Effect.fn("p0.kicad")(function* (input) {
      yield* localCaller;
      const host = yield* PluginHost;
      const result = yield* host
        .invoke({ pluginId: "kicad", action: name, input })
        .pipe(Effect.mapError(failure));
      return yield* decode(result).pipe(
        Effect.mapError(() => new P0ApiError({ detail: "Invalid KiCad plugin response." })),
      );
    }),
  });
};

// WorkspaceFileSystem reads absolute and `~/` paths anywhere on the host, so refuse them here.
const BoardPath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^(?![~/\\\s])[^:]+\.kicad_pcb$/),
).annotate({ description: "Relative to this thread's working folder, ending in .kicad_pcb." });

const boardFiles = Effect.gen(function* () {
  const caller = yield* localCaller;
  const host = yield* PluginHost;
  const { plugins } = yield* host.snapshot;
  if (!plugins.some((p) => p.manifest.id === "kicad" && p.state === "running"))
    return yield* new P0ApiError({ detail: "Enable KiCad PCB in Settings → Plugins first." });
  // Not declared on p0_code, so a server built without a workspace can still register it.
  const files = yield* Effect.serviceOption(WorkspaceFileSystem);
  const projects = yield* Effect.serviceOption(ProjectService);
  if (Option.isNone(files) || Option.isNone(projects))
    return yield* new P0ApiError({ detail: "This server cannot open board files." });
  if (caller.worktreePath !== null) return { files: files.value, cwd: caller.worktreePath };
  const project = yield* projects.value
    .getShell(caller.projectId)
    .pipe(Effect.mapError(() => new P0ApiError({ detail: "Could not read this project." })));
  if (Option.isNone(project))
    return yield* new P0ApiError({ detail: "This thread's project was not found." });
  return { files: files.value, cwd: project.value.workspaceRoot };
});

const load = method(NAMESPACE, {
  name: "load",
  doc: "Read a board file of up to 1 MiB. Keep the text in the snippet and return only what you need.",
  input: Schema.Struct({ path: BoardPath }),
  output: Schema.Struct({ board: Schema.String }),
  run: Effect.fn("p0.kicad.load")(function* ({ path }) {
    const { files, cwd } = yield* boardFiles;
    const file = yield* files.readFile({ cwd, relativePath: path }).pipe(Effect.mapError(failure));
    if (file.readOnly)
      return yield* new P0ApiError({ detail: `${path} links outside this thread's folder.` });
    // A cut-off board saved back would destroy the rest of the file.
    if (file.truncated)
      return yield* new P0ApiError({ detail: `${path} is over the 1 MiB limit for p0.kicad.` });
    return { board: file.contents };
  }),
});

const save = method(NAMESPACE, {
  name: "save",
  doc: "Write a board file, replacing any existing one. Check drc first, and make sure the board has no unsaved changes in KiCad.",
  access: "write",
  input: Schema.Struct({ path: BoardPath, board: Schema.NonEmptyString }),
  output: Schema.Struct({ path: Schema.String }),
  run: Effect.fn("p0.kicad.save")(function* ({ path, board }) {
    const { files, cwd } = yield* boardFiles;
    if (Buffer.byteLength(board) > 1024 * 1024)
      return yield* new P0ApiError({ detail: "The board exceeds the 1 MiB limit for p0.kicad." });
    const saved = yield* files
      .writeFile({ cwd, relativePath: path, contents: board })
      .pipe(Effect.mapError(failure));
    return { path: saved.relativePath };
  }),
});

export const kicadNamespace = {
  name: NAMESPACE,
  doc: "KiCad PCB boards as .kicad_pcb text, in mm. Local Full access threads only. Work on the text in one snippet: load or create, edit, drc, save.",
  methods: [
    load,
    action("create", kicadActions.create, "New empty board with a rectangular outline."),
    action(
      "addSegment",
      kicadActions.addSegment,
      'Add one straight copper track. The layer and net must exist on the board; net "" means none. Returns the new board text.',
    ),
    action(
      "inspect",
      kicadActions.inspect,
      "List layers and nets, and count pads, tracks and vias.",
    ),
    action(
      "drc",
      kicadActions.drc,
      "Run KiCad's design rule check with its default rules, not the project's custom ones. total can exceed the violations listed.",
    ),
    save,
  ],
};
