import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { isAtomCommandInterrupted, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { formatModelSlugName } from "@t3tools/shared/model";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArchiveIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCheckIcon,
  ChevronDownIcon,
  GitBranchIcon,
  GripVerticalIcon,
  SquareIcon,
  SquareKanbanIcon,
} from "lucide-react";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { Fragment, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { isElectron } from "~/env";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  readEnvironmentServerConfigLoaded,
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useProfileThreads,
  useProjects,
  useQuietThreadShells,
} from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import { RelativeTime } from "../RelativeTime";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { WorkingDuration, type SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { ChangeRequestStatusIcon } from "../ThreadStatusIndicators";
import { useSupportsMultiplePullRequests } from "../../hooks/useSupportsMultiplePullRequests";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";
import {
  applyBoardFilters,
  boardActivity,
  boardCanArchive,
  boardCanStop,
  boardChildCounts,
  boardProviderInstanceId,
  boardPullRequest,
  boardScopedProjectKey,
  boardWorkingStartedAt,
  buildBoardColumns,
  groupBoardByProject,
  groupDerivedByColumn,
  resolveBoardDropAction,
  BOARD_COLUMNS,
  type BoardActivity,
  type BoardColumnId,
  type BoardThreadDerived,
} from "./agentsBoard.logic";
import {
  readAgentsBoardPreferences,
  saveAgentsBoardPreferences,
  type AgentsBoardPreferences,
} from "./agentsBoardPreferences";

const COLUMN_LABELS: Record<BoardColumnId, string | Msg> = {
  needsYou: msg({ context: "agents board column" })`Needs you`,
  working: msg({ context: "agents board column" })`Working`,
  done: msg({ context: "agents board column" })`Done`,
  idle: msg({ context: "agents board column" })`Idle`,
};

const COLUMN_DOT_CLASS: Record<BoardColumnId, string> = {
  needsYou: "bg-warning",
  working: "bg-info",
  done: "bg-success",
  idle: "bg-muted-foreground/40",
};

const ARCHIVE_DROP_ID = "archive-zone";

/**
 * Only the droppable under the pointer counts. Centre-distance collision picks the
 * archive pill by proximity, because a tall column's centre sits far off screen.
 */
const boardCollisionDetection = pointerWithin;

/** Clicks on the card's own buttons and links belong to those controls, not the drag. */
function isCardActionTarget(event: { readonly target: EventTarget | null }): boolean {
  return event.target instanceof HTMLElement && event.target.closest("button, a") !== null;
}

function threadRefOf(derived: BoardThreadDerived): ScopedThreadRef {
  return scopeThreadRef(derived.thread.environmentId, derived.thread.id);
}

function threadKeyOf(derived: BoardThreadDerived): string {
  return scopedThreadKey(threadRefOf(derived));
}

/** Marks a thread read the way opening it does: server visit where the server tracks visits. */
function useMarkThreadRead() {
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return (derived: BoardThreadDerived) => {
    const threadRef = threadRefOf(derived);
    // A visit is always the thread's own timestamp: the wake when there is one,
    // otherwise the shell stamp the sidebar and palette send. Never the client clock.
    const visitedAt = derived.wokeAt ?? derived.thread.updatedAt;
    if (readEnvironmentServerConfigLoaded(threadRef.environmentId)) {
      void visitThread({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, visitedAt },
      });
      return;
    }
    markThreadVisited(scopedThreadKey(threadRef), visitedAt);
  };
}

interface BoardFilterOption {
  readonly value: string;
  readonly label: string;
}

function BoardFilterSelect(props: {
  readonly label: string;
  readonly value: string | null;
  readonly allLabel: string;
  readonly options: ReadonlyArray<BoardFilterOption>;
  readonly onChange: (value: string | null) => void;
}) {
  const selected = props.options.find((option) => option.value === props.value);
  return (
    <Select
      value={props.value ?? "all"}
      onValueChange={(value) => props.onChange(value === "all" ? null : value)}
    >
      <SelectTrigger aria-label={props.label} size="sm" className="w-auto">
        <SelectValue>{selected?.label ?? props.allLabel}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        <SelectItem value="all">{props.allLabel}</SelectItem>
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ActivityText(props: { readonly activity: BoardActivity }) {
  const gt = useGT();
  const { activity } = props;
  switch (activity.kind) {
    case "approval":
      return <>{gt`Waiting for approval`}</>;
    case "input":
      return <>{gt`Waiting for your input`}</>;
    case "guest":
      return <>{gt`Guest message waiting`}</>;
    case "failed":
      return <>{gt`Run failed`}</>;
    case "limited":
      return <>{gt`Usage limit reached`}</>;
    case "woke":
      return <>{gt`Woke from snooze`}</>;
    case "planReady":
      return <>{gt`Plan Ready`}</>;
    case "goal":
      return <>{gt`Working on a goal`}</>;
    case "waitingOnThread":
      return <>{gt`Waiting on another thread`}</>;
    case "task":
      return <>{activity.text}</>;
    case "preparing":
      return <>{gt({ context: "agents board activity" })`Setting up`}</>;
    case "working":
      return <>{gt({ context: "agents board activity" })`Working`}</>;
    case "done":
      return <>{gt({ context: "agents board activity" })`Done`}</>;
    case "idle":
      return <>{gt({ context: "agents board activity" })`Idle`}</>;
  }
}

function PullRequestChip(props: { readonly derived: BoardThreadDerived }) {
  const gt = useGT();
  const m = useMessages();
  const { thread } = props.derived;
  const supportsMultiple = useSupportsMultiplePullRequests(thread.environmentId);
  const openPrLink = useOpenPrLink(threadRefOf(props.derived));
  const pr = boardPullRequest(thread, supportsMultiple);
  if (pr === null) return null;
  const stateLabel =
    pr.state === "merged"
      ? m(msg({ context: "pull request state" })`Merged`)
      : pr.state === "closed"
        ? m(msg({ context: "pull request state" })`Closed`)
        : pr.isDraft
          ? m(msg({ context: "pull request state" })`Draft`)
          : m(msg({ context: "pull request state" })`Open`);
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={gt`Open pull request ${{ number: pr.number }}`}
      onClick={(event) => {
        openPrLink(event, pr.url, threadRefOf(props.derived));
      }}
      onPointerDown={(event) => event.stopPropagation()}
      className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <ChangeRequestStatusIcon state={pr.state} isDraft={pr.isDraft} className="size-3 shrink-0" />
      <span className="tabular-nums">#{pr.number}</span>
      {pr.stateKnown ? <span className="text-muted-foreground">{stateLabel}</span> : null}
    </a>
  );
}

function BoardCard(props: {
  readonly derived: BoardThreadDerived;
  readonly projectLabel: string | null;
  readonly environmentLabel: string | null;
  readonly machineKind: EnvironmentMachineKind;
  readonly providerEntry: SidebarProviderEntry | null;
  readonly childCount: number;
  readonly onOpen: (derived: BoardThreadDerived) => void;
  readonly onStop: (derived: BoardThreadDerived) => Promise<void>;
  readonly onArchive: (derived: BoardThreadDerived) => void;
  readonly onMarkRead: (derived: BoardThreadDerived) => void;
}) {
  const gt = useGT();
  const [stopping, setStopping] = useState(false);
  const { thread } = props.derived;
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: threadKeyOf(props.derived),
  });
  const activity = boardActivity(props.derived);
  const canArchive = boardCanArchive(thread);
  const canStop = boardCanStop(thread);
  const startedAt = boardWorkingStartedAt(thread);
  const selectedModel = props.providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, props.providerEntry?.driverKind)
    : formatModelSlugName(thread.modelSelection.model);
  const runningSubagents = thread.runningSubagentCount ?? 0;

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    await props.onStop(props.derived);
    setStopping(false);
  };

  return (
    <article
      ref={setNodeRef}
      data-board-card={threadKeyOf(props.derived)}
      className={cn(
        "flex cursor-pointer flex-col gap-2 rounded-lg border border-border bg-card p-3 shadow-xs",
        isDragging && "cursor-grabbing opacity-40",
      )}
      onPointerDown={(event) => {
        if (isCardActionTarget(event)) return;
        listeners?.onPointerDown?.(event);
      }}
      onClick={(event) => {
        if (isCardActionTarget(event)) return;
        props.onOpen(props.derived);
      }}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <GripVerticalIcon
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 cursor-grab text-muted-foreground/60 active:cursor-grabbing"
        />
        <button
          type="button"
          onClick={() => props.onOpen(props.derived)}
          className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {thread.title}
        </button>
        <span className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Open ${{ title: thread.title }}`}
            onClick={() => props.onOpen(props.derived)}
          >
            <ArrowUpRightIcon />
          </Button>
          {canStop ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Stop ${{ title: thread.title }}`}
              disabled={stopping}
              aria-busy={stopping}
              onClick={() => void stop()}
            >
              <SquareIcon />
            </Button>
          ) : null}
          {props.derived.isUnread || props.derived.isWoke ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Mark read ${{ title: thread.title }}`}
              onClick={() => props.onMarkRead(props.derived)}
            >
              <CheckCheckIcon />
            </Button>
          ) : null}
          {canArchive ? (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Archive ${{ title: thread.title }}`}
              onClick={() => props.onArchive(props.derived)}
            >
              <ArchiveIcon />
            </Button>
          ) : null}
        </span>
      </div>

      <p className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          <ActivityText activity={activity} />
        </span>
        {props.derived.column === "working" && startedAt !== null ? (
          <span className="shrink-0 tabular-nums">
            <WorkingDuration environmentId={thread.environmentId} startedAt={startedAt} />
          </span>
        ) : null}
      </p>

      <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
        {props.providerEntry !== null ? (
          <span className="inline-flex items-center gap-1">
            <ProviderInstanceIcon
              driverKind={props.providerEntry.driverKind}
              displayName={props.providerEntry.displayName}
              badgeLabel={props.providerEntry.badgeLabel}
              accentColor={props.providerEntry.accentColor}
              acpRegistryAgentId={props.providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={props.providerEntry.acpRegistryIconUrl}
              size="compact"
              iconClassName="size-3.5"
            />
            <span className="max-w-28 truncate">{modelLabel}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1">
            <BotIcon className="size-3.5" aria-hidden />
            <span className="max-w-28 truncate">{modelLabel}</span>
          </span>
        )}
        {props.projectLabel !== null ? (
          <span className="max-w-36 truncate rounded-md bg-muted px-1.5 py-0.5">
            {props.projectLabel}
          </span>
        ) : null}
        {props.environmentLabel !== null ? (
          <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5">
            <EnvironmentMachineIcon kind={props.machineKind} className="size-3 shrink-0" />
            <span className="max-w-28 truncate">{props.environmentLabel}</span>
          </span>
        ) : null}
        {thread.branch !== null ? (
          <span className="inline-flex max-w-40 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5">
            <GitBranchIcon className="size-3 shrink-0" aria-hidden />
            <span className="truncate tabular-nums">{thread.branch}</span>
          </span>
        ) : thread.worktreePath !== null ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5">
            <T>Worktree</T>
          </span>
        ) : null}
        <PullRequestChip derived={props.derived} />
        {runningSubagents > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5">
            <BotIcon className="size-3 shrink-0" aria-hidden />
            {gt`${plural(
              { count: runningSubagents },
              {
                one: part`${{ count: runningSubagents }} subagent running`,
                other: part`${{ count: runningSubagents }} subagents running`,
              },
            )}`}
          </span>
        ) : null}
        {props.childCount > 0 ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5">
            {gt`${plural(
              { count: props.childCount },
              {
                one: part`${{ count: props.childCount }} child thread`,
                other: part`${{ count: props.childCount }} child threads`,
              },
            )}`}
          </span>
        ) : null}
      </div>

      <p className="text-2xs text-muted-foreground">
        <T context="agents board last activity">Last activity</T>{" "}
        <RelativeTime timestamp={thread.updatedAt} />
      </p>
    </article>
  );
}

function BoardColumn(props: {
  readonly columnId: BoardColumnId;
  readonly dropId: string;
  readonly entries: ReadonlyArray<BoardThreadDerived>;
  readonly renderCard: (derived: BoardThreadDerived) => ReactNode;
}) {
  const m = useMessages();
  const { setNodeRef, isOver } = useDroppable({ id: props.dropId });
  return (
    <section
      ref={setNodeRef}
      aria-label={m(COLUMN_LABELS[props.columnId])}
      className={cn(
        "flex min-h-24 min-w-64 flex-1 flex-col gap-2 rounded-lg border border-dashed border-transparent p-1",
        isOver && "border-ring bg-accent/40",
      )}
    >
      {props.entries.map((derived) => (
        <Fragment key={threadKeyOf(derived)}>{props.renderCard(derived)}</Fragment>
      ))}
    </section>
  );
}

function BoardColumnsRow(props: {
  readonly laneKey: string;
  readonly columns: Record<BoardColumnId, ReadonlyArray<BoardThreadDerived>>;
  readonly renderCard: (derived: BoardThreadDerived) => ReactNode;
}) {
  const m = useMessages();
  return (
    <div className="overflow-x-auto pb-1">
      <div className="flex min-w-max gap-3">
        {BOARD_COLUMNS.map((columnId) => (
          <div key={columnId} className="flex w-72 shrink-0 flex-col gap-2">
            <h3 className="flex items-center gap-2 px-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
              <span
                aria-hidden
                className={cn("size-2 shrink-0 rounded-full", COLUMN_DOT_CLASS[columnId])}
              />
              <span>{m(COLUMN_LABELS[columnId])}</span>
              <span className="tabular-nums">{props.columns[columnId].length}</span>
            </h3>
            <BoardColumn
              columnId={columnId}
              dropId={`drop:${props.laneKey}:${columnId}`}
              entries={props.columns[columnId]}
              renderCard={props.renderCard}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export function AgentsBoardPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const [preferences, setPreferences] = useState<AgentsBoardPreferences>(
    readAgentsBoardPreferences,
  );
  const localVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const delegatedUnderParent = useDelegatedUnderParent();
  const profileShells = useProfileThreads(useQuietThreadShells());
  // The board lists the same threads the sidebar lists: a task that renders under
  // its parent, a departed handoff copy and an archived thread stay out.
  const shells = filterVisibleThreadListThreads(profileShells, { delegatedUnderParent });
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const machinesById = useEnvironmentMachines();
  const projectGroups = useSidebarProjectGroups();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const { archiveThread } = useThreadActions();
  const confirmThreadArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const markRead = useMarkThreadRead();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const [activeDerived, setActiveDerived] = useState<BoardThreadDerived | null>(null);

  const updatePreferences = (patch: Partial<AgentsBoardPreferences>) => {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    saveAgentsBoardPreferences(next);
  };

  // Snooze deadlines, not a ticking clock: the page re-renders when a wake
  // comes due (and on shell pushes), so a settled board does no per-minute work.
  const now = new Date(useSnoozeWakeClock(profileShells)).toISOString();
  const derived = buildBoardColumns(shells, {
    now,
    lastVisitedAtOf: (thread) =>
      resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
  }).derived;
  const childCounts = boardChildCounts(profileShells, now);
  const projectByScopedKey = new Map<string, (typeof projects)[number]>(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );

  const logicalKeyByScopedKey = new Map<string, string>(
    projectGroups.flatMap((group) =>
      group.memberProjectRefs.map(
        (ref) => [`${ref.environmentId}:${ref.projectId}`, group.projectKey] as const,
      ),
    ),
  );
  const projectLabelByKey = new Map<string, string>(
    projectGroups.map((group) => [group.projectKey, group.displayName] as const),
  );
  const projectLabelFor = (derivedEntry: BoardThreadDerived): string | null => {
    const scopedKey = boardScopedProjectKey(derivedEntry.thread);
    const logicalKey = logicalKeyByScopedKey.get(scopedKey);
    if (logicalKey !== undefined) return projectLabelByKey.get(logicalKey) ?? null;
    const project = projectByScopedKey.get(scopedKey);
    return project && !project.isScratch ? project.title : null;
  };

  const buildOptions = (
    values: ReadonlyArray<{ readonly value: string; readonly label: string }>,
  ): ReadonlyArray<BoardFilterOption> => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value.value, (counts.get(value.value) ?? 0) + 1);
    const labels = new Map(values.map((value) => [value.value, value.label] as const));
    return [...counts.entries()]
      .map(([value, count]) => ({ value, label: `${labels.get(value) ?? value} (${count})` }))
      .sort((left, right) => left.label.localeCompare(right.label));
  };

  const projectOptions = buildOptions(
    derived.map((entry) => {
      const logicalKey =
        logicalKeyByScopedKey.get(boardScopedProjectKey(entry.thread)) ??
        boardScopedProjectKey(entry.thread);
      return { value: logicalKey, label: projectLabelFor(entry) ?? logicalKey };
    }),
  );
  const providerOptions = buildOptions(
    derived.map((entry) => {
      const instanceId = boardProviderInstanceId(entry.thread);
      const providerEntry = providerEntriesByEnvironment
        .get(entry.thread.environmentId)
        ?.get(instanceId);
      return {
        value: instanceId,
        label: providerEntry?.displayName ?? formatModelSlugName(entry.thread.modelSelection.model),
      };
    }),
  );
  const environmentOptions = buildOptions(
    derived.map((entry) => ({
      value: entry.thread.environmentId,
      label: environmentLabelById.get(entry.thread.environmentId) ?? entry.thread.environmentId,
    })),
  );

  // A saved filter whose project, provider or environment has left the board
  // must not hide every card: drop it here so the trigger and the cards agree.
  const validFilter = (value: string | null, options: ReadonlyArray<BoardFilterOption>) =>
    value !== null && options.some((option) => option.value === value) ? value : null;
  const filters = {
    projectKey: validFilter(preferences.projectKey, projectOptions),
    providerInstanceId: validFilter(preferences.providerInstanceId, providerOptions),
    environmentId: validFilter(preferences.environmentId, environmentOptions),
  };
  const filtered = applyBoardFilters(derived, filters, logicalKeyByScopedKey);
  const hasActiveFilters =
    filters.projectKey !== null ||
    filters.providerInstanceId !== null ||
    filters.environmentId !== null;

  const showEnvironment = environments.length > 1;
  // Mouse and pen drag from the card body. A finger pan belongs to scrolling, so
  // touch users act through the card's own buttons, which cover every drop.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const openThread = (derivedEntry: BoardThreadDerived) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRefOf(derivedEntry)),
    });
  };

  const stopThread = async (derivedEntry: BoardThreadDerived) => {
    const result = await interruptTurn({
      environmentId: derivedEntry.thread.environmentId,
      input: { threadId: derivedEntry.thread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Could not stop agent` });
    }
  };

  const archiveDerived = async (derivedEntry: BoardThreadDerived) => {
    if (confirmThreadArchive) {
      // Without the local dialog there is nowhere to ask, so the board does not
      // archive behind the setting; the sidebar's menu returns the same way.
      const api = readLocalApi();
      if (api === undefined) return;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(gt`Archive thread "${{ title: derivedEntry.thread.title }}"?`),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    const result = await archiveThread(threadRefOf(derivedEntry));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({ type: "error", title: gt`Could not archive thread` });
    }
  };

  const onDragEnd = (event: DragEndEvent) => {
    const activeId = String(event.active.id);
    setActiveDerived(null);
    if (event.over === null) return;
    // The shell may have changed the thread while the drag was open, so the drop
    // decides on the current derivation, not the one the drag started with.
    const dragged = derived.find((entry) => threadKeyOf(entry) === activeId);
    if (dragged === undefined) return;
    const overId = String(event.over.id);
    const target: BoardColumnId | "archive" | null = overId.startsWith("drop:")
      ? (overId.slice(overId.lastIndexOf(":") + 1) as BoardColumnId)
      : overId === ARCHIVE_DROP_ID
        ? "archive"
        : null;
    if (target === null) return;
    const action = resolveBoardDropAction({
      target,
      column: dragged.column,
      canMarkRead: dragged.isUnread || dragged.isWoke,
      canArchive: boardCanArchive(dragged.thread),
    });
    if (action.kind === "archive") void archiveDerived(dragged);
    else if (action.kind === "markRead") markRead(dragged);
    else if (target === "archive") {
      toastManager.add({
        type: "error",
        title: gt`Cannot archive while the provider is active.`,
      });
    }
  };

  const renderCard = (derivedEntry: BoardThreadDerived) => {
    const providerEntry =
      providerEntriesByEnvironment
        .get(derivedEntry.thread.environmentId)
        ?.get(boardProviderInstanceId(derivedEntry.thread)) ?? null;
    return (
      <BoardCard
        derived={derivedEntry}
        projectLabel={projectLabelFor(derivedEntry)}
        environmentLabel={
          showEnvironment
            ? (environmentLabelById.get(derivedEntry.thread.environmentId) ?? null)
            : null
        }
        machineKind={machinesById.get(derivedEntry.thread.environmentId) ?? "server"}
        providerEntry={providerEntry}
        childCount={childCounts.get(scopedThreadKey(threadRefOf(derivedEntry))) ?? 0}
        onOpen={openThread}
        onStop={stopThread}
        onArchive={archiveDerived}
        onMarkRead={markRead}
      />
    );
  };

  const columns = groupDerivedByColumn(filtered);
  const lanes = preferences.groupByProject
    ? groupBoardByProject(filtered, logicalKeyByScopedKey)
    : null;
  const collapsedLanes = new Set(preferences.collapsedLaneKeys);
  const toggleLane = (projectKey: string) => {
    const next = new Set(collapsedLanes);
    if (next.has(projectKey)) next.delete(projectKey);
    else next.add(projectKey);
    updatePreferences({ collapsedLaneKeys: [...next] });
  };
  const needsYouCount = filtered.filter((entry) => entry.column === "needsYou").length;
  const workingCount = filtered.filter((entry) => entry.column === "working").length;

  return (
    <SidebarInset
      {...workspaceAreaProps("board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <DndContext
        sensors={sensors}
        collisionDetection={boardCollisionDetection}
        onDragStart={(event) => {
          const key = String(event.active.id);
          setActiveDerived(derived.find((entry) => threadKeyOf(entry) === key) ?? null);
        }}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActiveDerived(null)}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader electron={isElectron} className="border-b">
            <WorkspaceBreadcrumb ariaLabel={gt`Agents board breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="flex items-center gap-1.5">
                  <SquareKanbanIcon className="size-4" aria-hidden />
                  <T>Agents board</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <span className="ms-auto hidden text-xs text-muted-foreground sm:block">
              {gt`${{ needsYou: needsYouCount }} ${plural(
                { n: needsYouCount },
                { one: "needs you", other: "need you" },
              )} · ${{ working: workingCount }} working`}
            </span>
          </WorkspacePageHeader>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-none">
            <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
              <Button
                size="sm"
                variant={preferences.groupByProject ? "secondary" : "outline"}
                aria-pressed={preferences.groupByProject}
                onClick={() => updatePreferences({ groupByProject: !preferences.groupByProject })}
              >
                <T>Group by project</T>
              </Button>
              <BoardFilterSelect
                label={gt`Project`}
                allLabel={gt`All projects`}
                value={filters.projectKey}
                options={projectOptions}
                onChange={(value) => updatePreferences({ projectKey: value })}
              />
              <BoardFilterSelect
                label={gt`Provider`}
                allLabel={gt`All providers`}
                value={filters.providerInstanceId}
                options={providerOptions}
                onChange={(value) => updatePreferences({ providerInstanceId: value })}
              />
              <BoardFilterSelect
                label={gt`Environment`}
                allLabel={gt`All environments`}
                value={filters.environmentId}
                options={environmentOptions}
                onChange={(value) => updatePreferences({ environmentId: value })}
              />
              {hasActiveFilters ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    updatePreferences({
                      projectKey: null,
                      providerInstanceId: null,
                      environmentId: null,
                    })
                  }
                >
                  <T>Clear filters</T>
                </Button>
              ) : null}
              <span className="ms-auto text-xs text-muted-foreground tabular-nums">
                {gt`${plural(
                  { count: filtered.length },
                  {
                    one: part`${{ count: filtered.length }} thread`,
                    other: part`${{ count: filtered.length }} threads`,
                  },
                )}`}
              </span>
            </div>

            <div className="flex min-h-0 flex-col gap-6 px-5 pt-4 pb-24">
              {!bootstrapped ? (
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-hidden>
                  {BOARD_COLUMNS.map((columnId) => (
                    <Skeleton key={columnId} className="h-28 w-full" />
                  ))}
                </div>
              ) : derived.length === 0 ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  <T>No threads yet. Start a thread and it will show up here.</T>
                </p>
              ) : filtered.length === 0 ? (
                <div className="flex flex-col items-center gap-3 py-12 text-center">
                  <p className="text-sm text-muted-foreground">
                    <T>No threads match these filters.</T>
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      updatePreferences({
                        projectKey: null,
                        providerInstanceId: null,
                        environmentId: null,
                      })
                    }
                  >
                    <T>Clear filters</T>
                  </Button>
                </div>
              ) : lanes !== null ? (
                lanes.map((lane) => {
                  const label =
                    projectLabelByKey.get(lane.projectKey) ??
                    projectByScopedKey.get(lane.projectKey)?.title ??
                    lane.projectKey;
                  const collapsed = collapsedLanes.has(lane.projectKey);
                  return (
                    <section key={lane.projectKey} aria-label={label}>
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => toggleLane(lane.projectKey)}
                        className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-sm font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <ChevronDownIcon
                          aria-hidden
                          className={cn(
                            "size-4 shrink-0 text-muted-foreground",
                            collapsed && "-rotate-90",
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                        <span className="text-xs font-normal text-muted-foreground tabular-nums">
                          {lane.count}
                        </span>
                      </button>
                      {collapsed ? null : (
                        <BoardColumnsRow
                          laneKey={lane.projectKey}
                          columns={lane.columns}
                          renderCard={renderCard}
                        />
                      )}
                    </section>
                  );
                })
              ) : (
                <BoardColumnsRow laneKey="all" columns={columns} renderCard={renderCard} />
              )}
            </div>
          </div>

          <ArchiveDropZone active={activeDerived !== null} />
        </div>
        <DragOverlay>
          {activeDerived === null ? null : (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-card p-3 shadow-md">
              <GripVerticalIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="max-w-64 truncate text-sm font-medium">
                {activeDerived.thread.title}
              </span>
            </div>
          )}
        </DragOverlay>
      </DndContext>
    </SidebarInset>
  );
}

function ArchiveDropZone(props: { readonly active: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: ARCHIVE_DROP_ID });
  return (
    <div
      ref={setNodeRef}
      data-board-archive-zone=""
      aria-hidden={!props.active}
      className={cn(
        "pointer-events-none fixed inset-x-0 bottom-4 z-10 mx-auto flex w-fit items-center gap-2 rounded-full border border-dashed px-4 py-2 text-sm text-muted-foreground shadow-xs backdrop-blur",
        props.active ? "opacity-100" : "opacity-0",
        isOver
          ? "border-destructive bg-destructive/10 text-destructive"
          : "border-border bg-background/80",
      )}
    >
      <ArchiveIcon className="size-4" aria-hidden />
      <span>
        <T>Drop to archive</T>
      </span>
    </div>
  );
}
