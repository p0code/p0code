import {
  OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  ScheduledTaskRunStatus,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  resolveProject,
  withThreadTools,
} from "./thread.ts";

const taskRow = (task: OrchestratorMcpScheduledTask) => ({
  scheduledTaskId: task.scheduledTaskId,
  projectId: task.projectId,
  title: task.title,
  state: task.blockedByPolicy !== undefined ? "blocked" : task.enabled ? "active" : "paused",
  lastRunStatus: task.lastRunStatus,
  nextRunAt: task.nextRunAt,
  boundThreadId: task.boundThreadId,
  schedule: task.schedule.type === "webhook" ? { type: "webhook" } : task.schedule,
});

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to all projects."),
    Flag.optional,
  ),
  status: Flag.Literals("status", ScheduledTaskRunStatus.literals).pipe(
    Flag.withDescription("Filter by the most recent run, including tasks that are now paused."),
    Flag.optional,
  ),
  state: Flag.Literals("state", ["active", "paused", "blocked"]).pipe(
    Flag.withDescription("Filter by current state. Policy blocks take precedence over pauses."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List scheduled tasks on this server with their last status and next run.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, access: "read-only", clientLabel: "p0 schedule cli" },
      Effect.fn("cli.schedule.list")(function* (tools) {
        const { tasks } = yield* tools.call(
          "list_scheduled_tasks",
          Option.isSome(flags.project)
            ? { projectId: (yield* resolveProject(tools, flags.project.value)).id }
            : {},
          OrchestratorMcpListScheduledTasksResult,
        );
        const rows = tasks
          .map(taskRow)
          .filter(
            (row) =>
              (Option.isNone(flags.status) || row.lastRunStatus === flags.status.value) &&
              (Option.isNone(flags.state) || row.state === flags.state.value),
          );
        if (flags.json) return yield* printJson(rows);
        for (const row of rows) {
          yield* Console.log(
            [
              row.lastRunStatus.padEnd(9),
              row.state.padEnd(7),
              row.schedule.type.padEnd(10),
              (row.nextRunAt ?? "-").padEnd(24),
              row.title.replaceAll(/[\s\p{Cc}]+/gu, " "),
              row.projectId,
              row.scheduledTaskId,
            ].join("  "),
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const scheduleCommand = Command.make("schedule").pipe(
  Command.withDescription("Inspect scheduled tasks on the running p0code server."),
  Command.withSubcommands([listCommand]),
);
