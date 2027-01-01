import { useAtomValue } from "@effect/atom-react";
import { textDirection } from "~/textDirection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  sideThreadComposer,
  sideThreadKindOf,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isTerminalSubagentStatus,
  workflowMemberModelSelection,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  GitBranchIcon,
  GitForkIcon,
  SearchIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  use,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import {
  readThreadShell,
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
  useServerConfigs,
} from "~/state/entities";
import { useEnvironment, useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDateTimeTimestamp, formatShortTimestamp } from "~/timestampFormat";

import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { arrangeJudges } from "./judgePanelRows";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { phaseElapsed } from "./ThreadLineageWorkflowRow";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";
import {
  buildSubagentPanelLines,
  createSubagentCreationLookup,
  formatSubagentDay,
  localDayIndex,
  resolvePanelSubagentStopTarget,
  subagentRowTitle,
  subagentStatusBucket,
  toSubagentElapsedInput,
  type PanelSubagentStopTarget,
  type SubagentPanelLine,
  type SubagentStatusFilter,
} from "./threadSubagentsPanel.logic";

const ROW_CLASS =
  "group/subagent-row relative flex w-full items-center gap-2 rounded-md py-1 pr-1.5 text-left transition-colors hover:bg-accent/60";
const HOVER_HIDE_CLASS =
  "transition-opacity group-hover/subagent-row:opacity-0 group-has-[[data-subagent-action]:focus-visible]/subagent-row:opacity-0 pointer-coarse:opacity-0";
const TRIGGER_CLASS =
  "flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const TOOLBAR_MIN_ROWS = 8;
const FOCUS_TARGETS = "[data-subagent-trigger]";

const STATUS_FILTERS = [
  ["working", "running"],
  ["done", "completed"],
  ["failed", "failed"],
  ["stopped", "interrupted"],
  ["idle", "idle"],
] as const satisfies ReadonlyArray<
  readonly [SubagentStatusFilter, ThreadSubagentOverviewRow["status"]]
>;

interface PanelCtxValue {
  readonly rememberRemoteTitle: (rowKey: string, title: string | null) => void;
  readonly searchRef: RefObject<HTMLInputElement | null>;
  readonly focusFirstRef: RefObject<(() => void) | null>;
  readonly judges: ReturnType<typeof arrangeJudges>;
  readonly threadRef: ScopedThreadRef;
  readonly currentThread: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "worktreePath" | "branch"
  > | null;
  readonly currentProject: ReturnType<typeof useProjects>[number] | undefined;
  readonly projects: ReadonlyArray<ReturnType<typeof useProjects>[number]>;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>;
  readonly openSurfaceIds: ReadonlySet<string>;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly createdAtOf: (row: ThreadSubagentOverviewRow) => DateTime.Utc | null;
  readonly shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly matches: ReturnType<typeof buildSubagentPanelLines>["matches"];
  /** Expanded workflows and phases, kept here because rows unmount as they scroll away. */
  readonly expanded: ReadonlyMap<string, boolean>;
  readonly setExpanded: (key: string, value: boolean) => void;
  readonly stoppingId: string | null;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
  readonly openSideThread: (threadId: ThreadId, intent: SideThreadOpenIntent) => void;
  readonly openInMain: (threadId: ThreadId) => void;
  readonly stopTarget: (stopKey: string, target: PanelSubagentStopTarget) => void;
}

const PanelCtx = createContext<PanelCtxValue | null>(null);

function nonEmptyTitle(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function formatCompactPreview(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^Requested model [^;\n]+;\s*the provider reported running [^\n]+?\.(?=\s|$)\s*/i, "")
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/[*`#]+/g, "")
    .trim();
  return subagentCardDetail(cleaned.length > 0 ? cleaned : raw);
}

function focusOpenedPanelThread(parentRef: ScopedThreadRef, childThreadId: ThreadId) {
  const kind = sideThreadKindOf(
    readThreadShell(scopeThreadRef(parentRef.environmentId, childThreadId))?.source ?? null,
  );
  requestWorkspaceFocus(
    kind !== null && sideThreadComposer(kind) === "composer"
      ? {
          area: "panel",
          selector: `[data-side-chat-pane="${CSS.escape(childThreadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
        }
      : { area: "panel" },
  );
}

/** Creation time as the row's leading column; a day its section does not name is spelled out. */
function CreatedTime(props: { readonly at: DateTime.Utc; readonly day: number | null }) {
  const gt = useGT();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const iso = DateTime.formatIso(props.at);
  const day = localDayIndex(DateTime.toEpochMillis(props.at));
  const time = formatShortTimestamp(iso, timestampFormat);
  const date = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(day * 86_400_000);
  return (
    <time dateTime={iso} className="shrink-0 whitespace-nowrap text-foreground/80 tabular-nums">
      <span aria-hidden>{day === props.day ? time : `${date} ${time}`}</span>
      <span className="sr-only">
        {gt`Created ${{ time: formatDateTimeTimestamp(iso, timestampFormat) }}`}
      </span>
    </time>
  );
}

/** Full creation time, plus the latest run's start when a retry or follow-up came later. */
function SubagentTimes(props: {
  readonly createdAt: DateTime.Utc | null;
  readonly startedAt: DateTime.Utc | null;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { createdAt, startedAt } = props;
  if (createdAt === null) return null;
  const format = (at: DateTime.Utc) =>
    formatDateTimeTimestamp(DateTime.formatIso(at), timestampFormat);
  const ranAgain =
    startedAt !== null &&
    DateTime.toEpochMillis(startedAt) - DateTime.toEpochMillis(createdAt) >= 60_000;
  return (
    <span className="block px-1 pb-1 text-xs text-muted-foreground tabular-nums">
      <span className="block">
        <T>
          Created <Var>{format(createdAt)}</Var>
        </T>
      </span>
      {ranAgain ? (
        <span className="block">
          <T>
            Latest run started <Var>{format(startedAt)}</Var>
          </T>
        </span>
      ) : null}
    </span>
  );
}

function RowActionButton(props: {
  readonly label: string;
  readonly tooltip?: ReactNode;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          data-subagent-action=""
          variant="ghost"
          size="icon-micro"
          aria-label={props.label}
          disabled={props.disabled}
          onClick={(event) => {
            event.stopPropagation();
            props.onClick();
          }}
          className="relative"
        >
          {props.children}
        </Button>
      }
      label={props.tooltip ?? props.label}
    />
  );
}

function SubagentRowTrailing(props: {
  readonly status: ThreadSubagentOverviewRow["status"];
  readonly active: boolean;
  readonly attention?: string | null;
  readonly timing: ReturnType<typeof toSubagentElapsedInput>;
}) {
  const m = useMessages();
  const failed = props.status === "failed";
  const hasElapsed = deriveSubagentElapsedMs(props.timing, 0) !== null;
  const showLabel = props.active || failed || Boolean(props.attention) || !hasElapsed;
  return (
    <span
      className={cn(
        "flex items-center gap-1",
        props.attention || props.active
          ? "text-info"
          : failed
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {showLabel ? (
        <span className={props.attention ? "font-medium" : undefined}>
          {props.attention ?? threadRelationshipStatusLabel(props.status, m)}
        </span>
      ) : null}
      {hasElapsed ? (
        <>
          {props.active || failed || props.attention ? <span aria-hidden>·</span> : null}
          <span className="text-muted-foreground">
            <AgentElapsed agent={props.timing} compact />
          </span>
        </>
      ) : null}
    </span>
  );
}

/** A row with no thread to open is still a keyboard stop: its tooltip holds its details. */
function SubagentRowTrigger({
  openProps,
  ...props
}: ComponentProps<"button"> &
  ComponentProps<"div"> & { readonly openProps?: Record<string, unknown> | null | undefined }) {
  return openProps ? (
    <button
      type="button"
      {...props}
      {...openProps}
      data-subagent-trigger=""
      className={cn(TRIGGER_CLASS, "cursor-pointer")}
    />
  ) : (
    <div {...props} role="group" tabIndex={0} data-subagent-trigger="" className={TRIGGER_CLASS} />
  );
}

function SubagentRowLayout(props: {
  readonly rowId?: string;
  readonly depth: number;
  readonly rail?: boolean;
  readonly avatar: ReactNode;
  readonly title: string;
  readonly titleBadge?: ReactNode;
  readonly trailing?: ReactNode;
  readonly meta?: ReactNode;
  readonly created?: ReactNode;
  readonly tooltip?: ReactNode;
  readonly triggerProps?: Record<string, unknown> | null;
  readonly endAccessory?: ReactNode;
  readonly actions?: ReactNode;
}) {
  const clampedDepth = Math.min(props.depth, 3);
  const hasActions = Boolean(props.actions);
  const body = (
    <>
      {props.avatar}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className="min-w-0 truncate text-sm font-medium text-foreground"
            dir={textDirection(props.title)}
          >
            {props.title}
          </span>
          {props.titleBadge}
          {props.trailing ? (
            <span
              className={cn(
                "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums",
                hasActions && HOVER_HIDE_CLASS,
              )}
            >
              {props.trailing}
            </span>
          ) : null}
        </span>
        {props.meta || props.created ? (
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
            {props.created}
            {props.meta}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <div
      data-subagent-panel-row={props.rowId}
      className={ROW_CLASS}
      style={{ paddingLeft: `${0.5 + clampedDepth * 1.25}rem` }}
    >
      {props.rail ? (
        <span aria-hidden className="-ml-2 h-7 w-px shrink-0 bg-border/70" />
      ) : clampedDepth > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 h-1/2 w-2 rounded-bl-sm border-b border-l border-border/70"
          style={{ left: `${1.25 + (clampedDepth - 1) * 1.25}rem` }}
        />
      ) : null}
      {props.tooltip ? (
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={<SubagentRowTrigger openProps={props.triggerProps} />}
          >
            {body}
          </TooltipTrigger>
          {props.tooltip}
        </Tooltip>
      ) : (
        <SubagentRowTrigger openProps={props.triggerProps}>{body}</SubagentRowTrigger>
      )}
      {props.endAccessory}
      {props.actions ? (
        <span
          className={cn(
            "absolute top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-r-md bg-background py-0.5 pr-0.5 pl-4",
            props.endAccessory ? "right-9" : "right-1",
            "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
            "pointer-events-none opacity-0 group-hover/subagent-row:pointer-events-auto group-hover/subagent-row:opacity-100",
            "has-[[data-subagent-action]:focus-visible]:pointer-events-auto has-[[data-subagent-action]:focus-visible]:opacity-100",
            "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
          )}
        >
          <span aria-hidden className="absolute inset-0 bg-accent/60" />
          {props.actions}
        </span>
      ) : null}
    </div>
  );
}

function RemoteSubagentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly day: number | null;
  readonly subagent: OrchestrationV2Subagent & {
    readonly remoteChild: NonNullable<OrchestrationV2Subagent["remoteChild"]>;
  };
}) {
  const ctx = use(PanelCtx)!;
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { row, subagent } = props;
  const { remoteChild } = subagent;
  const childRef = scopeThreadRef(remoteChild.environmentId, remoteChild.threadId);
  const childShell = useQuietThreadShell(childRef);
  const connected = useEnvironment(remoteChild.environmentId)?.connection.phase === "connected";
  const titles = useEnvironmentQuery(
    connected && childShell === null
      ? orchestrationEnvironment.threadTitles({
          environmentId: childRef.environmentId,
          input: { threadIds: [childRef.threadId] },
        })
      : null,
  );
  const resolved =
    nonEmptyTitle(childShell?.title) ?? nonEmptyTitle(titles.data?.[childRef.threadId]);
  const title = formatSubagentDisplayTitle(resolved ?? subagentRowTitle(row) ?? gt`Subagent`);
  const { rememberRemoteTitle } = ctx;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- virtualized rows own the live title query, but search must still find it after the row scrolls away
  useEffect(() => {
    if (resolved || !titles.isPending) rememberRemoteTitle(row.key, resolved ? title : null);
  }, [rememberRemoteTitle, resolved, row.key, title, titles.isPending]);
  const createdAt = ctx.createdAtOf(row);
  const opener = useLinkedThreadOpener(ctx.threadRef, remoteChild, title);
  const provider = ctx.providersByEnvironment
    .get(remoteChild.environmentId)
    ?.find((entry) => entry.instanceId === subagent.providerInstanceId);
  const preview = formatCompactPreview(subagentDetailPreview(subagent));

  return (
    <SubagentRowLayout
      rowId={row.key}
      depth={row.depth}
      avatar={
        <EnvironmentSubagentAvatar
          environmentId={ctx.threadRef.environmentId}
          providerInstanceId={subagent.providerInstanceId}
          driver={provider?.driver}
          remote={remoteChild}
          status={row.status}
        />
      }
      title={title}
      titleBadge={
        <span className="shrink-0 text-2xs text-muted-foreground">
          <T>
            on <Var>{remoteChild.label}</Var>
          </T>
        </span>
      }
      trailing={
        <SubagentRowTrailing
          status={row.status}
          active={row.active}
          timing={toSubagentElapsedInput(row)}
        />
      }
      meta={
        preview ? (
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              row.status === "failed" ? "text-destructive/90" : "text-muted-foreground/85",
            )}
          >
            {preview}
          </span>
        ) : null
      }
      created={createdAt ? <CreatedTime at={createdAt} day={props.day} /> : null}
      triggerProps={opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : null}
      tooltip={
        <TooltipPopup side="left">
          <span className="block font-medium">{title}</span>
          <span className="block text-muted-foreground">
            {opener?.mode === "linked"
              ? gt`Read the thread on ${{ label: remoteChild.label }}`
              : gt`Open on ${{ label: remoteChild.label }}`}
          </span>
          <SubagentTimes createdAt={createdAt} startedAt={row.startedAt} />
        </TooltipPopup>
      }
    />
  );
}

function SubagentRowItem(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly day: number | null;
  readonly depthOverride?: number;
}) {
  const ctx = use(PanelCtx)!;
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { row } = props;
  const { subagent, rawSubagent, childShell, childThreadId, workflowGroup, status, active } = row;
  const depth = props.depthOverride ?? row.depth;
  const panel = ctx.judges.panels.get(row.key);
  const judge = ctx.judges.members.get(row.key);
  const showJudgeIssues = panel && (panel.failed > 0 || panel.waiting > 0 || panel.stopped > 0);
  const workflowKey = row.key;
  const workflowExpanded =
    panel?.expanded ?? ctx.expanded.get(workflowKey) ?? (ctx.matches !== null || row.subtreeActive);

  if (subagent?.remoteChild !== undefined) {
    return (
      <RemoteSubagentRow
        row={row}
        day={props.day}
        subagent={{ ...subagent, remoteChild: subagent.remoteChild }}
      />
    );
  }

  const title = judge
    ? gt`Judge ${{ number: judge.slot }}`
    : panel
      ? gt`Judges panel`
      : (subagentRowTitle(row) ?? gt`Subagent`);
  const createdAt = ctx.createdAtOf(row);
  const childSelection =
    subagent?.origin === "app_owned" ? childShell?.modelSelection : subagent?.modelSelection;
  const providerInstanceId =
    childSelection?.instanceId ?? subagent?.providerInstanceId ?? childShell?.providerInstanceId;
  const provider = ctx.providers?.find((entry) => entry.instanceId === providerInstanceId);
  const driver = provider?.driver ?? subagent?.driver;
  const childProject = ctx.projects.find((project) => project.id === childShell?.projectId);
  const metadata = resolveSubagentMetadata(
    {
      model: subagent?.model ?? null,
      modelSelection: childSelection ?? childShell?.modelSelection,
      provider,
      parentThread: ctx.currentThread,
      childThread: childShell,
      parentProject: ctx.currentProject,
      childProject,
    },
    m,
  );
  const modelLabel = metadata.modelSlug !== null ? metadata.modelLabel : (judge?.model ?? null);
  const branchLabel =
    childShell?.branch && childShell.branch !== ctx.currentThread?.branch
      ? childShell.branch
      : null;
  const failed = status === "failed";
  const requestLabel = (shell: OrchestrationV2ThreadShell | null) => {
    const kind = shell === null ? null : subagentRequest(shell);
    return kind === "approval"
      ? gt`Needs approval`
      : kind === "user_input"
        ? gt`Needs input`
        : null;
  };
  const attention = requestLabel(childShell);
  const preview = formatCompactPreview(
    (subagent ? subagentDetailPreview(subagent) : null) ??
      (childShell?.latestVisibleMessage?.role === "assistant"
        ? childShell.latestVisibleMessage.text
        : null),
  );
  const timing = toSubagentElapsedInput(row);
  const hasElapsed = deriveSubagentElapsedMs(timing, 0) !== null;
  const stopTarget = resolvePanelSubagentStopTarget({
    subagent: rawSubagent ?? subagent,
    childThreadId,
    childThread: childShell,
    active,
    canOperate: ctx.canOperate,
    canOperateWorkflow: ctx.canOperateWorkflow,
  });
  const stopKey =
    stopTarget?.kind === "workflow"
      ? stopTarget.input.subagentId
      : (childThreadId ?? subagent?.id ?? row.key);
  const openTrigger = (id: ThreadId | null) =>
    id !== null ? trigger((intent) => ctx.openSideThread(id, intent)) : null;
  const openDot = (id: ThreadId | null) =>
    id !== null && ctx.openSurfaceIds.has(`thread:${id}`) ? (
      <span className="size-1.5 shrink-0 rounded-full bg-primary/70" />
    ) : null;

  const renderWorkflowMembers = (members: ReadonlyArray<RuntimeSubagent>) => (
    <ul className="m-0 list-none p-0">
      {members.map((member) => {
        const memberThreadId = member.childThreadId as ThreadId | null;
        const memberShell =
          memberThreadId === null ? null : (ctx.shellsById.get(memberThreadId) ?? null);
        const memberCreatedAt = memberShell?.createdAt ?? null;
        const memberAttention = requestLabel(memberShell);
        const memberFailed = member.status === "failed";
        const detail = subagentCardDetail(
          isTerminalSubagentStatus(member.status)
            ? (member.error ?? member.result ?? member.progress)
            : member.progress,
        );
        const descendants =
          memberThreadId !== null ? (ctx.workflowMemberDescendants.get(memberThreadId) ?? []) : [];
        return (
          <Fragment key={member.id}>
            <li className="list-none">
              <SubagentRowLayout
                depth={depth + 1}
                rail
                avatar={
                  providerInstanceId ? (
                    <EnvironmentSubagentAvatar
                      environmentId={ctx.threadRef.environmentId}
                      providerInstanceId={providerInstanceId}
                      driver={driver}
                      status={member.status}
                    />
                  ) : null
                }
                title={member.title}
                titleBadge={openDot(memberThreadId)}
                trailing={
                  <span
                    className={
                      memberAttention
                        ? "text-info font-medium"
                        : memberFailed
                          ? "text-destructive"
                          : "text-muted-foreground"
                    }
                  >
                    {memberAttention ??
                      (member.startedAt ? (
                        <AgentElapsed agent={member} compact />
                      ) : (
                        threadRelationshipStatusLabel(member.status, m)
                      ))}
                  </span>
                }
                meta={
                  detail ? (
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        memberFailed ? "text-destructive/90" : "text-muted-foreground/85",
                      )}
                    >
                      {detail}
                    </span>
                  ) : null
                }
                created={
                  memberCreatedAt ? <CreatedTime at={memberCreatedAt} day={props.day} /> : null
                }
                triggerProps={openTrigger(memberThreadId)}
                tooltip={
                  providerInstanceId ? (
                    <ThreadHoverCardPopup side="left">
                      <SubagentTooltipContent
                        title={member.title}
                        model={member.model}
                        providerInstanceId={providerInstanceId}
                        origin="provider_native"
                        modelSelection={workflowMemberModelSelection(member, providerInstanceId)}
                        provider={provider}
                        providers={ctx.providers}
                        driver={driver}
                        elapsed={<AgentElapsed agent={member} />}
                        status={member.status}
                        result={member.result ?? member.error}
                        progress={member.progress}
                      />
                      <SubagentTimes
                        createdAt={memberCreatedAt}
                        startedAt={member.startedAt ? DateTime.makeUnsafe(member.startedAt) : null}
                      />
                    </ThreadHoverCardPopup>
                  ) : null
                }
              />
            </li>
            {descendants
              .filter((descendant) => !ctx.matches || ctx.matches.rows.has(descendant.key))
              .map((descendant) => (
                <SubagentRowItem
                  key={descendant.key}
                  row={descendant}
                  day={props.day}
                  depthOverride={depth + 1 + descendant.depth}
                />
              ))}
          </Fragment>
        );
      })}
    </ul>
  );

  const matchingMembers = ctx.matches?.members;
  const visibleMembers = (members: ReadonlyArray<RuntimeSubagent>) =>
    matchingMembers ? members.filter((member) => matchingMembers.has(member.id)) : members;
  const phases =
    workflowGroup?.phases
      .map((phase) => ({ phase, members: visibleMembers(phase.members) }))
      .filter(({ members }) => members.length > 0) ?? [];
  const unphased = visibleMembers(workflowGroup?.unphasedMembers ?? []);
  const hasMembers = phases.length > 0 || unphased.length > 0;

  return (
    <>
      <SubagentRowLayout
        rowId={childThreadId ?? row.key}
        depth={depth}
        avatar={
          providerInstanceId ? (
            <EnvironmentSubagentAvatar
              environmentId={ctx.threadRef.environmentId}
              providerInstanceId={providerInstanceId}
              driver={driver}
              status={status}
            />
          ) : (
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted">
              <ThreadRelationshipIcon
                driver={driver}
                provider={provider}
                fallbackIcon={BotIcon}
                status={status}
              />
            </span>
          )
        }
        title={title}
        titleBadge={
          <>
            {openDot(childThreadId)}
            {panel ? (
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                <span aria-hidden>
                  {panel.completed}/{panel.total}
                </span>
                <span className="sr-only">
                  <T>
                    <Var>{panel.completed}</Var> of <Var>{panel.total}</Var> done
                  </T>
                </span>
              </span>
            ) : row.childCount > 0 ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
                <GitForkIcon aria-hidden className="size-3" />
                <span className="tabular-nums">{row.childCount}</span>
              </span>
            ) : null}
          </>
        }
        trailing={
          <SubagentRowTrailing
            status={status}
            active={active}
            attention={attention}
            timing={timing}
          />
        }
        meta={
          showJudgeIssues ? (
            <span className="truncate tabular-nums">
              {panel.failed > 0 ? (
                <span className="text-destructive">{gt`${{ count: panel.failed }} failed`}</span>
              ) : null}
              {panel.failed > 0 && (panel.waiting > 0 || panel.stopped > 0) ? " · " : null}
              {panel.waiting > 0 ? (
                <span className="text-info">{gt`${{ count: panel.waiting }} waiting`}</span>
              ) : null}
              {panel.waiting > 0 && panel.stopped > 0 ? " · " : null}
              {panel.stopped > 0 ? gt`${{ count: panel.stopped }} stopped` : null}
            </span>
          ) : judge ? (
            <span className="truncate text-foreground/80">{modelLabel}</span>
          ) : modelLabel || branchLabel || preview ? (
            <>
              {modelLabel ? <span className="shrink-0">{modelLabel}</span> : null}
              {branchLabel ? (
                <span className="inline-flex min-w-0 max-w-28 shrink-0 items-center gap-0.5 font-mono">
                  <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
                  <MiddleTruncate value={branchLabel} showTitle={false} />
                </span>
              ) : null}
              {preview ? (
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    failed ? "text-destructive/90" : "text-muted-foreground/85",
                  )}
                >
                  {modelLabel || branchLabel ? `· ${preview}` : preview}
                </span>
              ) : null}
            </>
          ) : null
        }
        created={createdAt ? <CreatedTime at={createdAt} day={props.day} /> : null}
        triggerProps={openTrigger(childThreadId)}
        tooltip={
          subagent && providerInstanceId ? (
            <ThreadHoverCardPopup side="left">
              <SubagentTooltipContent
                title={title}
                model={subagent.model ?? null}
                providerInstanceId={providerInstanceId}
                origin={subagent.origin}
                modelSelection={childSelection}
                provider={provider}
                providers={ctx.providers}
                driver={driver}
                elapsed={hasElapsed ? <AgentElapsed agent={timing} /> : null}
                status={status}
                result={subagent.result}
                progress={subagent.progress}
                parentThread={ctx.currentThread ?? undefined}
                childThread={childShell ?? undefined}
                parentProject={ctx.currentProject}
                childProject={childProject}
              />
              <SubagentTimes createdAt={createdAt} startedAt={row.startedAt} />
            </ThreadHoverCardPopup>
          ) : (
            <TooltipPopup side="left">
              <span className="block font-medium">{title}</span>
              <span className="block text-muted-foreground">
                {attention ?? threadRelationshipStatusLabel(status, m)}
              </span>
              <SubagentTimes createdAt={createdAt} startedAt={row.startedAt} />
            </TooltipPopup>
          )
        }
        endAccessory={
          hasMembers || panel ? (
            <Button
              variant="ghost"
              size="icon-micro"
              aria-expanded={workflowExpanded}
              aria-label={
                workflowExpanded ? gt`Collapse ${{ label: title }}` : gt`Expand ${{ label: title }}`
              }
              onClick={(event) => {
                event.stopPropagation();
                ctx.setExpanded(workflowKey, !workflowExpanded);
              }}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", workflowExpanded && "rotate-180")}
              />
            </Button>
          ) : null
        }
        actions={
          stopTarget !== null || childThreadId !== null ? (
            <>
              {stopTarget !== null ? (
                <RowActionButton
                  label={
                    stopTarget.kind === "workflow"
                      ? gt`Stop entire workflow`
                      : gt`Stop subagent ${{ threadTitle: title }}`
                  }
                  tooltip={
                    stopTarget.kind === "workflow" ? (
                      <T>Stop entire workflow</T>
                    ) : (
                      <T>Stop subagent</T>
                    )
                  }
                  disabled={ctx.stoppingId !== null}
                  onClick={() => ctx.stopTarget(stopKey, stopTarget)}
                >
                  {ctx.stoppingId === stopKey ? (
                    <Spinner size="xs" />
                  ) : (
                    <SquareIcon aria-hidden className="size-3 fill-current text-destructive" />
                  )}
                </RowActionButton>
              ) : null}
              {childThreadId !== null ? (
                <RowActionButton
                  label={gt`Open in main view`}
                  onClick={() => ctx.openInMain(childThreadId)}
                >
                  <ArrowUpRightIcon aria-hidden className="size-3.5" />
                </RowActionButton>
              ) : null}
            </>
          ) : null
        }
      />

      {hasMembers && workflowExpanded && providerInstanceId ? (
        <div className="flex flex-col">
          {phases.map(({ phase, members }) => {
            const phaseKey = `${workflowKey}:phase:${phase.index}`;
            const isOpen =
              ctx.expanded.get(phaseKey) ?? (ctx.matches !== null || phase.state === "running");
            return (
              <div key={phase.index} className="flex flex-col">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  data-subagent-trigger=""
                  onClick={() => ctx.setExpanded(phaseKey, !isOpen)}
                  style={{ paddingLeft: `${0.5 + Math.min(depth + 1, 3) * 1.25}rem` }}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-2xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                >
                  <span aria-hidden className="-ml-2 h-5 w-px shrink-0 bg-border/70" />
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                  />
                  <span className="min-w-0 flex-1 truncate">{phase.title}</span>
                  <span className="shrink-0 tabular-nums">
                    {phase.settledCount}/{phase.members.length}
                  </span>
                  <span className="shrink-0 tabular-nums empty:hidden">
                    <AgentElapsed agent={phaseElapsed(phase)} compact />
                  </span>
                </button>
                {isOpen ? renderWorkflowMembers(members) : null}
              </div>
            );
          })}
          {unphased.length > 0 ? renderWorkflowMembers(unphased) : null}
        </div>
      ) : null}
    </>
  );
}

function SubagentPanelToolbar(props: {
  readonly query: string;
  readonly filter: SubagentStatusFilter;
  readonly onQueryChange: (query: string) => void;
  readonly onFilterChange: (filter: SubagentStatusFilter) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { searchRef, focusFirstRef } = use(PanelCtx)!;
  const options: ReadonlyArray<readonly [SubagentStatusFilter, string]> = [
    ["all", gt`All`],
    ["attention", gt({ context: "workflow run status: it waits on a person" })`Needs you`],
    ...STATUS_FILTERS.map(
      ([value, status]) => [value, threadRelationshipStatusLabel(status, m)] as const,
    ),
  ];
  return (
    <div className="flex items-center gap-1.5 p-1.5">
      <InputGroup className="flex-1">
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          size="sm"
          ref={searchRef}
          type="search"
          aria-keyshortcuts="ArrowDown"
          onKeyDown={(event) => {
            if (
              event.key !== "ArrowDown" ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.ctrlKey ||
              event.altKey ||
              event.metaKey ||
              event.shiftKey ||
              !focusFirstRef.current
            )
              return;
            event.preventDefault();
            focusFirstRef.current();
          }}
          aria-label={gt`Search subagents`}
          placeholder={gt`Search subagents`}
          value={props.query}
          onChange={(event) => props.onQueryChange(event.target.value)}
        />
        {props.query ? (
          <InputGroupAddon align="inline-end">
            <Button
              variant="ghost"
              size="icon-micro"
              aria-label={gt`Clear search`}
              onClick={() => props.onQueryChange("")}
            >
              <XIcon aria-hidden />
            </Button>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
      <Select
        value={props.filter}
        onValueChange={(value) => {
          if (value !== null) props.onFilterChange(value);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-auto min-w-0 shrink-0"
          aria-label={gt`Filter by status`}
        >
          <SelectValue>{options.find(([value]) => value === props.filter)?.[1]}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={false}>
          {options.map(([value, label]) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** The footer's status counts, each a toggle for the filter it names. */
function SubagentStatusCounts(props: {
  readonly statuses: ReadonlyArray<ThreadSubagentOverviewRow["status"]>;
  readonly filter: SubagentStatusFilter;
  readonly onFilterChange: (filter: SubagentStatusFilter) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const counts = STATUS_FILTERS.map(([bucket]) => ({
    bucket,
    matching: props.statuses.filter((status) => subagentStatusBucket(status) === bucket),
  })).filter(({ matching }) => matching.length > 0);
  return (
    <div
      role="group"
      aria-label={gt`Filter by status`}
      className="flex h-7 max-w-full shrink-0 items-center"
    >
      {counts.map(({ bucket, matching }, index) => {
        const pressed = props.filter === bucket;
        return (
          <Fragment key={bucket}>
            {index > 0 ? <span aria-hidden>·</span> : null}
            <button
              type="button"
              aria-pressed={pressed}
              onClick={() => props.onFilterChange(pressed ? "all" : bucket)}
              className={cn(
                "min-w-0 cursor-pointer truncate rounded-sm px-0.5 py-0.5 outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                pressed && "bg-accent text-foreground",
              )}
            >
              {summarizeSubagentStatuses(matching, m)}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

function SubagentSectionHeader(props: {
  readonly line: SubagentPanelLine & { readonly kind: "header" };
  readonly today: number;
}) {
  const locale = useLocale();
  const { line } = props;
  return (
    <h3 className="flex h-7 items-center gap-1.5 px-2 text-2xs font-medium text-muted-foreground after:h-px after:flex-1 after:bg-border/60">
      {line.section === "working" ? (
        <span className="truncate text-info">
          <T>Working</T>
        </span>
      ) : (
        <span className="truncate text-foreground/80">
          {line.day === null ? (
            <T>Unknown date</T>
          ) : (
            formatSubagentDay(line.day, props.today, locale)
          )}
        </span>
      )}
      <span className="rounded bg-muted px-1 font-normal tabular-nums">{line.count}</span>
    </h3>
  );
}

interface LineFocusRequest {
  readonly key: string;
  readonly edge: "first" | "last";
}

function SubagentLine(props: {
  readonly line: SubagentPanelLine;
  readonly index: number;
  readonly lineCount: number;
  readonly today: number;
  readonly focusRequest: LineFocusRequest | null;
  readonly onFocused: () => void;
}) {
  const { line, focusRequest, onFocused } = props;
  const element = useRef<HTMLDivElement | null>(null);
  const edge = focusRequest?.key === line.key ? focusRequest.edge : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a line the arrow keys reach may mount only now, so it takes DOM focus itself
  useEffect(() => {
    if (edge === null) return;
    const targets = [...(element.current?.querySelectorAll<HTMLElement>(FOCUS_TARGETS) ?? [])];
    targets.at(edge === "first" ? 0 : -1)?.focus({ preventScroll: true });
    onFocused();
  }, [edge, onFocused]);
  return (
    <div
      ref={element}
      role="listitem"
      aria-posinset={props.index + 1}
      aria-setsize={props.lineCount}
      data-subagent-line={line.key}
    >
      {line.kind === "header" ? (
        <SubagentSectionHeader line={line} today={props.today} />
      ) : (
        <SubagentRowItem row={line.row} day={line.day} />
      )}
    </div>
  );
}

/** Only lines near the view are mounted: long threads launch hundreds of agents. */
function SubagentLineList(props: {
  readonly lines: ReadonlyArray<SubagentPanelLine>;
  readonly today: number;
}) {
  const gt = useGT();
  const { lines, today } = props;
  const { searchRef, focusFirstRef } = use(PanelCtx)!;
  const list = useRef<LegendListRef | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<LineFocusRequest | null>(null);
  const onFocused = useStableCallback(() => setFocusRequest(null));

  const focusLine = (from: number, step: 1 | -1) => {
    let index = from;
    while (lines[index]?.kind === "header") index += step;
    const line = lines[index];
    if (line === undefined) {
      if (index < 0) searchRef.current?.focus();
      return;
    }
    setFocusRequest({ key: line.key, edge: step === 1 ? "first" : "last" });
    void list.current?.scrollIndexIntoView({
      index,
      animated: false,
    });
  };
  // The first matching row can be outside the mounted window.
  useImperativeHandle(focusFirstRef, () => () => focusLine(0, 1));
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusLine(event.key === "Home" ? 0 : lines.length - 1, event.key === "Home" ? 1 : -1);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement;
    const line = target.closest<HTMLElement>("[data-subagent-line]");
    event.preventDefault();
    if (line === null) {
      focusLine(0, 1);
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : -1;
    // An expanded workflow is one line holding many stops.
    const stops = [...line.querySelectorAll<HTMLElement>(FOCUS_TARGETS)];
    const current = stops.findLastIndex(
      (stop) =>
        stop === target ||
        (stop.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    );
    const next = stops[current + step];
    if (next !== undefined) {
      next.focus();
      return;
    }
    focusLine(lines.findIndex((entry) => entry.key === line.dataset.subagentLine) + step, step);
  };

  return (
    <div
      role="list"
      aria-label={gt`Subagents`}
      className="isolate flex min-h-0 flex-1 flex-col overflow-hidden"
      onKeyDown={handleKeyDown}
      onFocus={(event) =>
        setFocusedKey(
          event.target.closest<HTMLElement>("[data-subagent-line]")?.dataset.subagentLine ?? null,
        )
      }
      onBlur={() => setFocusedKey(null)}
    >
      <LegendList<SubagentPanelLine>
        ref={list}
        data={lines}
        keyExtractor={(line) => line.key}
        getItemType={(line) => line.kind}
        recycleItems={false}
        extraData={{ focusRequest, today, lineCount: lines.length }}
        renderItem={({ item, index }) => (
          <SubagentLine
            line={item}
            index={index}
            lineCount={lines.length}
            today={today}
            focusRequest={focusRequest}
            onFocused={onFocused}
          />
        )}
        // Scrolling the focused row away must not unmount it and drop focus.
        alwaysRender={{
          keys: [focusedKey, focusRequest?.key].filter((key) => key != null),
        }}
        tabIndex={-1}
        estimatedItemSize={42}
        drawDistance={420}
        className="min-h-0 flex-1 overflow-x-hidden overscroll-contain px-1.5 pb-1.5"
      />
    </div>
  );
}

export function ThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const configs = useServerConfigs();
  if (configs.get(threadRef.environmentId) === undefined) return null;
  return <EnabledThreadSubagentsPanel threadRef={threadRef} />;
}

function EnabledThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;

  const searchRef = useRef<HTMLInputElement>(null);
  const focusFirstRef = useRef<(() => void) | null>(null);
  useOpenThreadFamily(threadRef, true);
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const currentShell = useQuietThreadShell(threadRef);
  const descendantShells = useDescendantSubagentShells(threadRef);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const hiddenKeys = useHiddenThreadKeys();
  const allProjects = useProjects();
  const reopenedRemoteTasks = useReopenedRemoteTasks(threadRef);
  const openSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // Searches reveal even collapsed phases. Preserve the normal layout when filtering ends.
  const [filteredExpanded, setFilteredExpanded] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [remoteTitles, setRemoteTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const rememberRemoteTitle = useStableCallback((key: string, title: string | null) => {
    setRemoteTitles((current) => {
      if ((current.get(key) ?? null) === title) return current;
      const next = new Map(current);
      if (title === null) next.delete(key);
      else next.set(key, title);
      return next;
    });
  });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SubagentStatusFilter>("all");
  const today = localDayIndex(Date.parse(`${useNowMinute()}:00.000Z`));

  const currentThread = projection?.thread ?? currentShell?.source ?? null;
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: threadId,
    projection,
    shells: descendantShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
    isThreadHidden: (targetId) => hiddenKeys.has(threadKey({ environmentId, threadId: targetId })),
    resolve: m,
  });

  const showToolbar =
    query !== "" ||
    filter === "attention" ||
    overview.totalCount >= TOOLBAR_MIN_ROWS ||
    overview.rows.some((row) => row.workflowGroup !== null);
  const createdAtOf = createSubagentCreationLookup(projection?.subagents ?? []);
  const filtering = query.trim() !== "" || filter !== "all";
  const judges = arrangeJudges(overview.rows, expanded, filtering);
  const shellsById = new Map(descendantShells.map((shell) => [shell.id, shell]));
  const { lines, matches } = buildSubagentPanelLines({
    remoteTitles,
    shellsById,
    rows: judges.visible,
    workflowMemberDescendants: overview.workflowMemberDescendants,
    createdAtOf,
    today,
    query,
    filter,
  });

  const changeFilter = (next: SubagentStatusFilter) => {
    setFilter(next);
    setFilteredExpanded(new Map());
  };
  const changeQuery = (next: string) => {
    setQuery(next);
    setFilteredExpanded(new Map());
  };
  const clearFilters = () => {
    setQuery("");
    setFilter("all");
  };

  const projects = allProjects.filter((project) => project.environmentId === environmentId);
  const openInMain = (targetThreadId: ThreadId) => {
    if (targetThreadId === threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };
  const stopTarget = async (stopKey: string, target: PanelSubagentStopTarget) => {
    if (stoppingId !== null) return;
    setStoppingId(stopKey);
    const result =
      target.kind === "workflow"
        ? await stopWorkflowCommand({ environmentId, input: target.input })
        : await interruptTurn({ environmentId, input: target.input });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          target.kind === "workflow" ? gt`Could not stop workflow` : gt`Could not stop subagent`,
      });
    }
  };

  if (overview.rows.length === 0) {
    const loadingEmpty =
      familyReadState === "pending" ||
      (familyReadState !== "failed" &&
        ((currentShell?.runningSubagentCount ?? 0) > 0 ||
          (currentShell?.pendingBackgroundTasks.some((task) => task.kind === "subagent") ??
            false)));
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        {loadingEmpty ? (
          <>
            <Spinner size="sm" />
            <p className="text-xs text-muted-foreground">
              <T>Loading…</T>
            </p>
          </>
        ) : (
          <>
            <BotIcon aria-hidden className="size-6 text-muted-foreground/60" />
            <p className="text-sm font-medium">
              {familyReadState === "failed" ? (
                <T>Could not load subagents</T>
              ) : (
                <T>No subagents yet</T>
              )}
            </p>
            {familyReadState === "failed" ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
              >
                <T>Retry</T>
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <TooltipProvider>
      <PanelCtx
        value={{
          rememberRemoteTitle,
          searchRef,
          focusFirstRef,
          threadRef,
          currentThread,
          currentProject: projects.find((project) => project.id === currentThread?.projectId),
          projects,
          providers: providersByEnvironment.get(environmentId),
          providersByEnvironment,
          openSurfaceIds: new Set(openSurfaces.map((surface) => surface.id)),
          workflowMemberDescendants: overview.workflowMemberDescendants,
          createdAtOf,
          shellsById,
          matches,
          judges,
          expanded: filtering ? filteredExpanded : expanded,
          setExpanded: (key, value) => {
            const update = filtering ? setFilteredExpanded : setExpanded;
            update((current) => new Map(current).set(key, value));
          },
          stoppingId,
          canOperate,
          canOperateWorkflow,
          openSideThread: (targetThreadId, intent) => {
            const target = openSideThread({
              threadRef: scopeThreadRef(environmentId, targetThreadId),
              panelRef: threadRef,
              intent,
              navigate: (ref) =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(ref),
                }),
            });
            if (target === "panel") focusOpenedPanelThread(threadRef, targetThreadId);
          },
          openInMain,
          stopTarget: (stopKey, target) => void stopTarget(stopKey, target),
        }}
      >
        <div data-testid="thread-subagents-panel" className="flex h-full min-h-0 flex-col">
          {showToolbar ? (
            <SubagentPanelToolbar
              query={query}
              filter={filter}
              onQueryChange={changeQuery}
              onFilterChange={changeFilter}
            />
          ) : null}
          {lines.length > 0 ? (
            <SubagentLineList lines={lines} today={today} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6">
              <p className="text-sm text-muted-foreground">
                <T>No matching subagents</T>
              </p>
              <Button size="xs" variant="outline" onClick={clearFilters}>
                <T>Clear filters</T>
              </Button>
            </div>
          )}
          {familyReadState === "failed" ? (
            <div className="flex items-center justify-between gap-2 border-t border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground">
              <span className="min-w-0 truncate">
                <T>Could not load subagents</T>
              </span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}

          {/* One line tall: a total that does not fit wraps out of view whole, never as a cut number. */}
          <footer className="flex h-7 shrink-0 flex-wrap content-start overflow-hidden border-t border-border/60 px-2 text-2xs text-muted-foreground tabular-nums">
            <SubagentStatusCounts
              statuses={overview.statuses}
              filter={filter}
              onFilterChange={changeFilter}
            />
            <span className="flex h-7 shrink-0 items-center gap-0.5 whitespace-nowrap">
              <span aria-hidden>·</span>
              {gt`${plural(
                { count: overview.totalCount },
                {
                  one: part`${{ count: overview.totalCount }} subagent`,
                  other: part`${{ count: overview.totalCount }} subagents`,
                },
              )}`}
            </span>
          </footer>
        </div>
      </PanelCtx>
    </TooltipProvider>
  );
}
