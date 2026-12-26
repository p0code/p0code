import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { PanelRightIcon } from "lucide-react";

import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
} from "~/state/entities";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

function AgentRow({
  threadRef,
  row,
}: {
  threadRef: ScopedThreadRef;
  row: ThreadSubagentOverviewRow;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const { subagent, childShell, childThreadId, status } = row;
  const remote = subagent?.remoteChild;
  const title = formatSubagentDisplayTitle(
    row.workflowGroup?.workflow.workflowName?.trim() ||
      childShell?.title.trim() ||
      subagent?.title?.trim() ||
      (subagent?.prompt.trim() && promptTitle(subagent.prompt)) ||
      gt`Subagent`,
  );
  const linked = useLinkedThreadOpener(threadRef, remote, title);
  const action = linked
    ? trigger(linked.open, { panel: linked.mode === "linked" })
    : childThreadId
      ? trigger((intent) => {
          openSideThread({
            threadRef: scopeThreadRef(threadRef.environmentId, childThreadId),
            panelRef: threadRef,
            intent,
            navigate: (ref) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(ref),
              }),
          });
        })
      : { onClick: () => useRightPanelStore.getState().open(threadRef, "subagents") };
  const request = childShell && subagentRequest(childShell);
  return (
    <li>
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        {...action}
        title={remote ? `${title} · ${remote.label}` : title}
      >
        <ThreadRelationshipIcon status={status} driver={subagent?.driver} />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(title)}>
          {title}
        </span>
        <span
          className={cn(
            "max-w-1/2 truncate text-2xs font-normal",
            request
              ? "text-warning"
              : status === "failed"
                ? "text-destructive"
                : row.active
                  ? "text-info"
                  : "text-muted-foreground",
          )}
        >
          {request === "approval"
            ? gt`Needs approval`
            : request === "user_input"
              ? gt`Needs input`
              : threadRelationshipStatusLabel(status, m)}
        </span>
      </ThreadDetailsControl>
    </li>
  );
}

export function ThreadDetailsSubagents({
  threadRef,
  compact,
}: {
  threadRef: ScopedThreadRef;
  compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const shells = useDescendantSubagentShells(threadRef);
  const hidden = useHiddenThreadKeys();
  const reopened = useReopenedRemoteTasks(threadRef);
  const owner = useQuietThreadShell(threadRef);
  // Use the same all-turn overview as the full panel, without mounting a family
  // subscription just for the details card. A follow-up reuses the child's row.
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: threadRef.threadId,
    projection,
    shells,
    reopenedRemoteTaskIds: reopened,
    isThreadHidden: (threadId) =>
      hidden.has(threadKey({ environmentId: threadRef.environmentId, threadId })),
    resolve: m,
  });
  const rows = overview.rows.filter((row) => row.depth === 0);
  const liveCount = rows.length
    ? overview.liveCount
    : Math.max(
        owner?.runningSubagentCount ?? 0,
        owner?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent").length ?? 0,
      );
  if (!rows.length && !liveCount) return null;
  const openPanel = () => useRightPanelStore.getState().open(threadRef, "subagents");
  const label = gt`Open subagents in panel`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-subagents-heading"
      data-thread-subagents-panel
      title={liveCount > 0 ? gt`Subagents · ${{ liveCount }} running` : gt`Subagents`}
      actions={
        <ThreadDetailsControl
          part="meta"
          size="xs"
          variant="ghost"
          aria-label={label}
          title={label}
          onClick={openPanel}
        >
          {overview.totalCount > 0 && <span className="tabular-nums">{overview.totalCount}</span>}
          <PanelRightIcon className="size-3.5" aria-hidden />
        </ThreadDetailsControl>
      }
    >
      {rows.length > 0 && (
        <ul className={cn("overflow-y-auto", compact ? "max-h-16" : "max-h-32")}>
          {rows.slice(0, compact ? 3 : 6).map((row) => (
            <AgentRow key={row.key} threadRef={threadRef} row={row} />
          ))}
        </ul>
      )}
    </ThreadDetailsSection>
  );
}
