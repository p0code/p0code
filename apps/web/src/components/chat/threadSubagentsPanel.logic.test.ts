import { arrangeJudges } from "./judgePanelRows";
import { deriveThreadSubagentsOverview } from "@t3tools/client-runtime/state/thread-subagents";
import {
  NodeId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import {
  buildSubagentPanelLines,
  createSubagentCreationLookup,
  formatSubagentDay,
  localDayIndex,
  type SubagentStatusFilter,
} from "./threadSubagentsPanel.logic";

const projection = makeThreadProjectionFixture();
const local = (day: number, hour: number) =>
  DateTime.makeUnsafe(new Date(2026, 2, day, hour).getTime());
const today = localDayIndex(new Date(2026, 2, 17, 12).getTime());

function agent(
  id: string,
  startedAt: DateTime.Utc | null,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: projection.thread.id,
    runId: null,
    parentNodeId: NodeId.make("root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex" as OrchestrationV2Subagent["driver"],
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(id),
    nativeTaskRef: null,
    prompt: id,
    title: id,
    model: null,
    status: "completed",
    result: null,
    startedAt,
    completedAt: startedAt,
    updatedAt: startedAt ?? local(17, 11),
    ...overrides,
  };
}

function outline(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  options: {
    readonly query?: string;
    readonly filter?: SubagentStatusFilter;
    readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
  } = {},
) {
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: projection.thread.id,
    projection: { runs: [], subagents },
    shells: options.shells ?? [],
  });
  return buildSubagentPanelLines({
    ...overview,
    shellsById: new Map(options.shells?.map((shell) => [shell.id, shell])),
    createdAtOf: createSubagentCreationLookup(subagents),
    today,
    query: options.query ?? "",
    filter: options.filter ?? "all",
  }).lines.map((line) =>
    line.kind === "header"
      ? `# ${
          line.section === "working"
            ? "Working"
            : line.day === null
              ? "Unknown"
              : formatSubagentDay(line.day, today, "en")
        } (${line.count})`
      : `${"  ".repeat(line.row.depth)}${line.row.subagent?.title ?? line.key}`,
  );
}

it("separates working agents and files the rest under the day each was created", () => {
  expect(
    outline([
      agent("last-year", DateTime.makeUnsafe(new Date(2025, 11, 31, 9).getTime())),
      agent("yesterday-late", local(16, 23)),
      agent("today-early", local(17, 0)),
      agent("today-late", local(17, 9)),
      agent("never-started", null),
      agent("live", local(10, 9), { status: "running", completedAt: null }),
    ]),
  ).toEqual([
    "# Working (1)",
    "live",
    "# Today (2)",
    "today-late",
    "today-early",
    "# Yesterday (1)",
    "yesterday-late",
    "# Wed, Dec 31, 2025 (1)",
    "last-year",
    "# Unknown (1)",
    "never-started",
  ]);
});

it("keeps an agent on its creation day after a retry", () => {
  const child = ThreadId.make("child");
  const records = [
    agent("first", local(15, 9), { childThreadId: child }),
    agent("retry", local(17, 9), { childThreadId: child }),
  ];
  expect(outline(records)).toEqual(["# Sun, Mar 15 (1)", "retry"]);

  // The child thread knows its creation even when only the retry's record is left.
  const shell = {
    ...projection.thread,
    id: child,
    createdAt: local(14, 9),
    lineage: {
      rootThreadId: projection.thread.id,
      parentThreadId: projection.thread.id,
      relationshipToParent: "subagent",
    },
    status: "completed",
    activityRunStatus: null,
    latestRunStartedAt: local(17, 10),
  } as unknown as OrchestrationV2ThreadShell;
  expect(outline(records.slice(1), { shells: [shell] })).toEqual(["# Sat, Mar 14 (1)", "retry"]);
});

it("keeps the launcher of a nested match, and drops everything else", () => {
  const agents = [
    agent("launcher", local(17, 8), { origin: "provider_native" }),
    agent("nested-broken", local(17, 9), {
      origin: "provider_native",
      parentNodeId: NodeId.make("launcher"),
      status: "failed",
    }),
    agent("nested-fine", local(17, 9), {
      origin: "provider_native",
      parentNodeId: NodeId.make("launcher"),
    }),
    agent("other", local(16, 9)),
  ];
  const expected = ["# Today (2)", "launcher", "  nested-broken"];
  expect(outline(agents, { filter: "failed" })).toEqual(expected);
  expect(outline(agents, { query: " BROKEN " })).toEqual(expected);
  expect(outline(agents, { query: "broken", filter: "done" })).toEqual([]);
});

it("finds pending requests with their launcher and drops answered or stale requests", () => {
  const parent = agent("parent", local(17, 8));
  const shell = makeThreadFixture({
    id: ThreadId.make("reviewer"),
    title: "Reviewer",
    lineage: {
      rootThreadId: projection.thread.id,
      parentThreadId: parent.childThreadId,
      relationshipToParent: "subagent",
    },
  }).source;
  const waiting: OrchestrationV2ThreadShell = {
    ...shell,
    status: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("question"),
      kind: "user_input",
      createdAt: local(17, 10),
    },
  };
  const find = (child: OrchestrationV2ThreadShell) =>
    outline([parent, agent("other", local(17, 10))], {
      filter: "attention",
      query: "review",
      shells: [child],
    });
  expect(find(waiting)).toEqual(["# Working (1)", "parent", "  thread:reviewer"]);
  expect(find({ ...waiting, pendingRuntimeRequest: null })).toEqual([]);
  expect(find({ ...waiting, status: "completed" })).toEqual([]);
});

it("folds a finished judge panel and keeps slot order when expanded or searched", () => {
  const agents = ["Judges panel", "Judge 3: third", "Judge 1: first", "Judge 2: second"].map(
    (title, index) => agent("row-" + index, local(17, 10), { title }),
  );
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: projection.thread.id,
    projection: { runs: [], subagents: agents },
    shells: [],
  });
  const [base, ...rest] = overview.rows;
  const parent = { ...base!, childCount: 3 };
  const members = rest.map((r) => ({ ...r, depth: 1, parentThreadId: parent.childThreadId! }));
  const rows = [parent, ...members];
  const folded = arrangeJudges(rows, new Map(), false);
  expect(folded.visible).toEqual([parent]);
  expect(folded.panels.get(parent.key)).toEqual({
    completed: 3,
    total: 3,
    expanded: false,
    failed: 0,
    waiting: 0,
    stopped: 0,
  });
  for (const open of [
    arrangeJudges(rows, new Map([[parent.key, true]]), false),
    arrangeJudges(rows, new Map(), true),
  ]) {
    expect(open.visible.slice(1).map((r) => open.members.get(r.key)?.slot)).toEqual([1, 2, 3]);
  }
  const failed = arrangeJudges(
    [
      parent,
      { ...members[0]!, status: "failed" },
      { ...members[1]!, status: "waiting" },
      { ...members[2]!, status: "interrupted" },
    ],
    new Map(),
    false,
  );
  expect(failed.panels.get(parent.key)).toEqual({
    completed: 0,
    total: 3,
    expanded: true,
    failed: 1,
    waiting: 1,
    stopped: 1,
  });
  expect(arrangeJudges([parent, ...members.slice(1)], new Map(), false).panels.size).toBe(0);
});

it("counts a live judge request once even while its run continues", () => {
  const parent = agent("panel", local(17, 8), { title: "Judges panel" });
  const judge = (
    slot: number,
    status: "running" | "waiting" | "completed",
    kind: "command" | "user_input",
  ): OrchestrationV2ThreadShell => ({
    ...makeThreadFixture({
      id: ThreadId.make(`reviewer-${slot}`),
      title: `Judge ${slot}: reviewer`,
      lineage: {
        rootThreadId: projection.thread.id,
        parentThreadId: parent.childThreadId,
        relationshipToParent: "subagent",
      },
    }).source,
    status,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`question-${slot}`),
      kind,
      createdAt: local(17, 10),
    },
  });
  const { rows } = deriveThreadSubagentsOverview({
    currentThreadId: projection.thread.id,
    projection: { runs: [], subagents: [parent] },
    shells: [
      judge(1, "running", "user_input"),
      judge(2, "running", "command"),
      judge(3, "waiting", "user_input"),
      judge(4, "completed", "command"),
    ],
  });
  const key = rows[0]!.key;
  const folded = arrangeJudges(rows, new Map([[key, false]]), false);
  expect(folded.panels.get(key)).toMatchObject({
    completed: 1,
    total: 4,
    expanded: false,
    waiting: 3,
  });
});
