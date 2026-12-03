/** Where a dragged queued run lands: the order to show, and the run the server should put it before. */
export function moveQueuedRun<Id extends string>(
  order: ReadonlyArray<Id>,
  activeId: Id,
  overId: Id,
): { readonly order: ReadonlyArray<Id>; readonly beforeRunId: Id | null } | null {
  const from = order.indexOf(activeId);
  const to = order.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const next = order.toSpliced(from, 1).toSpliced(to, 0, activeId);
  return { order: next, beforeRunId: next[to + 1] ?? null };
}
