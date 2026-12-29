import { describe, expect, it } from "vite-plus/test";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import {
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2ThreadShell,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeRawThreadShell } from "../../test-fixtures";
import {
  type ThreadAgentsFilter,
  filterThreadAgents,
  resolveSubagentRowPresentation,
  workflowRail,
} from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("leads with the result once the agent has settled", () => {
    const row = resolveSubagentRowPresentation({
      ...base,
      status: "completed",
      progress: "Reading files",
      result: "Found two\n  problems",
    });

    expect(row.detail).toBe("Found two problems");
    expect(row.tone).toBe("completed");
    expect(row.statusLabel).toBe("Completed");
  });
});

type WorkflowAgent = OrchestrationV2SubagentWorkflow["agents"][number];

const workflowRailOf = (
  agents: ReadonlyArray<WorkflowAgent>,
  status: "running" | "completed" = "running",
) =>
  workflowRail(
    deriveWorkflowGroups(
      projectedSubagentsToRuntime([
        {
          id: "workflow",
          title: "Mobile Stop review",
          prompt: "",
          model: null,
          status,
          result: null,
          startedAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-08-01T10:00:05.000Z"),
          workflow: {
            phases: [
              { index: 0, title: "Inspect" },
              { index: 1, title: "Verify" },
              { index: 2, title: "Report" },
            ],
            agents,
          },
        },
      ]),
    )[0]!,
  );

const agent = (
  index: number,
  phaseIndex: number | undefined,
  state: WorkflowAgent["state"],
  overrides: Partial<WorkflowAgent> = {},
): WorkflowAgent => ({
  index,
  label: `agent ${index}`,
  state,
  ...(phaseIndex === undefined ? {} : { phaseIndex }),
  ...overrides,
});

describe("workflowRail", () => {
  it("keeps declared phases without agents and gives unphased agents a stop", () => {
    const rail = workflowRailOf([
      agent(1, 0, "completed"),
      agent(2, 1, "running"),
      agent(3, undefined, "queued"),
    ]);

    expect(rail.map((item) => [item.title, item.tone, item.members.length])).toEqual([
      ["Inspect", "completed", 1],
      ["Verify", "working", 1],
      ["Report", "queued", 0],
      ["Other", "queued", 1],
    ]);
  });
});

describe("filterThreadAgents", () => {
  const row = (
    title: string,
    depth: number,
    status: ThreadSubagentOverviewRow["status"],
    workflowGroup: unknown = null,
  ) =>
    ({
      key: title,
      childThreadId: ThreadId.make(title),
      depth,
      status,
      subagent: { ...base, title, status, model: null },
      workflowGroup,
    }) as unknown as ThreadSubagentOverviewRow;
  const memberThread = ThreadId.make("member-thread");
  const member = (id: string, status: string, childThreadId: ThreadId | null = null) => ({
    id,
    title: id,
    status,
    childThreadId,
    progress: null,
    result: null,
    error: null,
    model: null,
  });
  const overview = {
    rows: [
      row("Build", 0, "completed"),
      row("Lint", 1, "completed"),
      row("Fix types", 2, "failed"),
      row("Docs", 1, "completed"),
      row("Review", 0, "running", {
        workflow: { title: "Review", workflowName: null },
        phases: [{ members: [member("reader", "completed"), member("judge", "failed")] }],
        unphasedMembers: [member("helper", "completed", memberThread)],
      }),
    ],
    workflowMemberDescendants: new Map([
      [memberThread, [row("Dig", 1, "completed"), row("Probe", 2, "failed")]],
    ]),
  };
  const shown = (
    query: string,
    tone: ThreadAgentsFilter["tone"],
    shells: ReadonlyArray<OrchestrationV2ThreadShell> = [],
  ) => {
    const result = filterThreadAgents(overview, { query, tone }, shells);
    return {
      rows: result.rows.map(({ key }) => key),
      members: result.memberIds && [...result.memberIds],
      descendants: [...result.memberDescendants.values()].flat().map(({ key }) => key),
    };
  };

  it("keeps the agents above a match, inside workflows too", () => {
    expect(shown("", "failed")).toEqual({
      rows: ["Build", "Lint", "Fix types", "Review"],
      members: ["judge", "helper"],
      descendants: ["Dig", "Probe"],
    });
    expect(shown(" DOCS ", null)).toEqual({
      rows: ["Build", "Docs"],
      members: [],
      descendants: [],
    });
    expect(shown("review", "completed")).toEqual({
      rows: ["Review"],
      members: ["reader", "helper"],
      descendants: [],
    });
    expect(shown("docs", "failed").rows).toEqual([]);
  });

  it("keeps parents of live requests and clears them after an answer without a row status change", () => {
    const waiting = makeRawThreadShell({
      id: ThreadId.make("Fix types"),
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("Lint"),
        relationshipToParent: "subagent",
      },
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
      },
    });
    const find = (shell: OrchestrationV2ThreadShell) => shown("types", "attention", [shell]).rows;
    expect(find(waiting)).toEqual(["Build", "Lint", "Fix types"]);
    expect(find({ ...waiting, pendingRuntimeRequest: null })).toEqual([]);
    expect(find({ ...waiting, status: "completed" })).toEqual([]);
    expect(find({ ...waiting, creationSource: "provider" })).toEqual([]);
    expect(shown("docs", "attention", [waiting]).rows).toEqual([]);
  });

  it("finds approvals on workflow members and their nested agents", () => {
    const approval = makeRawThreadShell({
      id: memberThread,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent",
      },
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("approve"),
        kind: "command",
        createdAt: DateTime.makeUnsafe("2026-08-01T10:00:00.000Z"),
      },
    });
    expect(shown("", "attention", [approval])).toEqual({
      rows: ["Review"],
      members: ["helper"],
      descendants: [],
    });
    expect(shown("", "attention", [{ ...approval, id: ThreadId.make("Probe") }])).toEqual({
      rows: ["Review"],
      members: ["helper"],
      descendants: ["Dig", "Probe"],
    });
  });
});
