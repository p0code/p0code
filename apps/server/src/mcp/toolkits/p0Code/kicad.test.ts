import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { kicadPlugin } from "../../../plugins/kicad.ts";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { WorkspaceFileSystem } from "../../../workspace/WorkspaceFileSystem.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { kicadNamespace } from "./kicad.ts";

const threadId = ThreadId.make("owner");
const cwd = "/worktrees/board";

const setup = (
  file: {
    readonly truncated?: boolean;
    readonly readOnly?: boolean;
    readonly disabled?: boolean;
  } = {},
) => {
  const calls: Array<unknown> = [];
  const call = (
    name: string,
    input: unknown,
    modes: Parameters<typeof liveThreadShell>[1] = {},
    scope: Partial<McpInvocationScope> = {},
  ) =>
    kicadNamespace.methods
      .find((entry) => entry.name === name)!
      .run(input)
      .pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(McpInvocationContext, {
              environmentId: EnvironmentId.make("local"),
              requestNamespace: "provider:test",
              thread: {
                threadId,
                providerSessionId: "provider:test",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
              ...scope,
            }),
            Layer.mock(ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({ ...liveThreadShell(threadId, modes), worktreePath: cwd }),
            }),
            Layer.mock(PluginHost)({
              snapshot: Effect.succeed({
                plugins: file.disabled
                  ? []
                  : [
                      {
                        manifest: kicadPlugin.manifest,
                        origin: "bundled",
                        enabled: true,
                        state: "running",
                        message: null,
                      },
                    ],
              }),
              invoke: (request) => {
                calls.push(request);
                return Effect.succeed({ board: "(kicad_pcb)" });
              },
            }),
            Layer.mock(ProjectService)({}),
            Layer.mock(WorkspaceFileSystem)({
              readFile: (request) => {
                calls.push(request);
                return Effect.succeed({
                  relativePath: request.relativePath,
                  contents: "(kicad_pcb)",
                  byteLength: 11,
                  truncated: false,
                  ...file,
                });
              },
              writeFile: (request) => {
                calls.push(request);
                return Effect.succeed({ relativePath: request.relativePath });
              },
            }),
          ),
        ),
      );
  return { call, calls };
};

const board = "(kicad_pcb)";
const refused = <E, R>(call: Effect.Effect<unknown, E, R>) => call.pipe(Effect.asVoid, Effect.flip);

it.effect("reaches the plugin and board files only for a live local Full access thread", () =>
  Effect.gen(function* () {
    const { call, calls } = setup();
    for (const [name, input] of [
      ["create", { width: 40, height: 30 }],
      ["load", { path: "main.kicad_pcb" }],
      ["save", { path: "main.kicad_pcb", board }],
    ] as const) {
      yield* refused(call(name, input, { runtimeMode: "auto" }));
      yield* refused(call(name, input, { interactionMode: "plan" }));
      yield* refused(call(name, input, { activeRunId: null }));
      yield* refused(call(name, input, {}, { runtimeModeCeiling: "auto" }));
      yield* refused(
        call(
          name,
          input,
          {},
          { client: { sessionId: "client", label: "Outside", access: "full-access" } },
        ),
      );
    }
    expect(calls).toEqual([]);

    expect(yield* call("create", { width: 40, height: 30 })).toEqual({ board });
    expect(yield* call("load", { path: "pcb/main.kicad_pcb" })).toEqual({ board });
    yield* call("save", { path: "pcb/main.kicad_pcb", board });
    expect(calls).toEqual([
      { pluginId: "kicad", action: "create", input: { width: 40, height: 30 } },
      { cwd, relativePath: "pcb/main.kicad_pcb" },
      { cwd, relativePath: "pcb/main.kicad_pcb", contents: board },
    ]);
  }),
);

it.effect("keeps disabled plugins and oversized saves away from the workspace", () =>
  Effect.gen(function* () {
    const disabled = setup({ disabled: true });
    const path = "main.kicad_pcb";
    yield* refused(disabled.call("load", { path }));
    yield* refused(disabled.call("save", { path, board }));
    expect(disabled.calls).toEqual([]);
    const enabled = setup();
    yield* refused(enabled.call("save", { path, board: "界".repeat(350000) }));
    expect(enabled.calls).toEqual([]);
  }),
);

it.effect("refuses host paths and files that are not boards", () =>
  Effect.gen(function* () {
    const { call, calls } = setup();
    for (const path of [
      "/etc/main.kicad_pcb",
      " /etc/main.kicad_pcb",
      "~/main.kicad_pcb",
      "C:\\main.kicad_pcb",
      "\\\\host\\share\\main.kicad_pcb",
      "package.json",
    ]) {
      yield* refused(call("load", { path }));
      yield* refused(call("save", { path, board }));
    }
    expect(calls).toEqual([]);
  }),
);

it.effect("never hands back a cut-off board or one outside the thread's folder", () =>
  Effect.gen(function* () {
    for (const file of [{ truncated: true }, { readOnly: true }]) {
      yield* refused(setup(file).call("load", { path: "main.kicad_pcb" }));
    }
  }),
);
