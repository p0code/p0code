import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";

type Row = ThreadSubagentOverviewRow;
type Panel = { completed: number; total: number; expanded: boolean };
type Judge = { slot: number; model: string };
const label = (row: Row) => row.rawSubagent?.title ?? row.subagent?.title ?? row.childShell?.title;

/** The coordinator creates numbered leaf tasks concurrently. Completion order isn't slot order.
 * Only compact a complete, unambiguous family. A custom child or nested task keeps the usual tree. */
export function arrangeJudges(
  rows: readonly Row[],
  expanded: ReadonlyMap<string, boolean>,
  filtering: boolean,
) {
  const panels = new Map<string, Panel>();
  const members = new Map<string, Judge>();
  const visible: Row[] = [];
  for (let index = 0; index < rows.length; index++) {
    const parent = rows[index]!;
    visible.push(parent);
    if (parent.childCount === 0 || parent.workflowGroup || label(parent) !== "Judges panel")
      continue;
    const entries: { row: Row; judge: Judge }[] = [];
    for (const row of rows.slice(index + 1, index + 1 + parent.childCount)) {
      const match = /^Judge ([1-9]\d*): (.+)$/.exec(label(row) ?? "");
      if (
        !match ||
        row.parentThreadId !== parent.childThreadId ||
        row.depth !== parent.depth + 1 ||
        row.childCount ||
        row.workflowGroup ||
        row.subagent?.remoteChild
      )
        break;
      entries.push({ row, judge: { slot: Number(match[1]), model: match[2]! } });
    }
    if (
      entries.length !== parent.childCount ||
      new Set(entries.map((e) => e.judge.slot)).size !== entries.length
    )
      continue;
    const completed = entries.filter((entry) => entry.row.status === "completed").length;
    const open = expanded.get(parent.key) ?? (parent.subtreeActive || completed !== entries.length);
    if (!filtering) panels.set(parent.key, { completed, total: entries.length, expanded: open });
    if (filtering || open) {
      for (const { row, judge } of entries.sort((a, b) => a.judge.slot - b.judge.slot)) {
        members.set(row.key, judge);
        visible.push(row);
      }
    }
    index += entries.length;
  }
  return { panels, members, visible };
}
