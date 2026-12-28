import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ArrowRightIcon, EllipsisIcon, SlidersHorizontalIcon } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { memo, useRef, useState } from "react";

import { useAtomValue } from "@effect/atom-react";
import { observeResize } from "~/lib/observeResize";
import { useEnvironmentIdentificationMode, usePrimarySettings } from "../../hooks/useSettings";
import {
  SIDEBAR_NAVIGATION_ENTRIES,
  useHiddenNavigationEntries,
} from "../../hooks/useHiddenNavigationEntries";
import { shortcutLabelForCommand } from "../../keybindings";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { cn } from "../../lib/utils";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import {
  useDevicesSupported,
  useIssuesSupported,
  usePullRequestsSupported,
} from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Menu, MenuItem, MenuPopup, MenuTrigger, MenuSeparator } from "../ui/menu";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";

import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarNavigationItems, useSidebarLinks } from "./SidebarNavigationItems";
import { SidebarAccountProfileToggle } from "./SidebarAccountProfileMenu";
import { SidebarComputerPreview } from "./SidebarComputerPreview";
import { DesktopUpdateBanner } from "./DesktopUpdateBanner";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { SidebarYearReviewNudge } from "./SidebarYearReviewNudge";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="ml-[var(--workspace-titlebar-content-left)] flex shrink-0 items-center gap-1">
          {isElectron ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

interface Utility {
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
  readonly unread?: boolean;
}

function SidebarUtilities({
  items,
  slots,
  hiddenSettings,
}: {
  items: readonly Utility[];
  slots: number;
  hiddenSettings: Utility | null;
}) {
  const gt = useGT();
  const group = useRef<HTMLLIElement>(null);
  const [customizing, setCustomizing] = useState(false);
  const visible = items.length <= slots && !hiddenSettings ? items : items.slice(0, slots - 1);
  const more = items.slice(visible.length);
  if (hiddenSettings) more.push(hiddenSettings);
  const dot = (
    <span
      aria-hidden
      className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
    />
  );
  return (
    <li
      ref={group}
      className="flex shrink-0 items-center gap-1"
      onContextMenu={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        setCustomizing(true);
      }}
    >
      {visible.map(({ icon, label, onClick, unread }) => (
        <SharedTooltipTrigger
          key={label}
          label={label}
          render={
            <SidebarMenuButton
              aria-label={label}
              className="relative w-7"
              onClick={onClick}
              size="icon"
            >
              {icon}
              {unread && dot}
            </SidebarMenuButton>
          }
        />
      ))}
      {more.length > 0 && (
        <Menu>
          <SharedTooltipTrigger
            label={gt`More`}
            render={
              <MenuTrigger
                render={
                  <SidebarMenuButton size="icon" className="relative w-7" aria-label={gt`More`} />
                }
              />
            }
          >
            <EllipsisIcon />
            {more.some((item) => item.unread) && dot}
          </SharedTooltipTrigger>
          <MenuPopup side="top" align="start">
            {more.map(({ icon, label, onClick, unread }) => (
              <MenuItem key={label} onClick={onClick}>
                {icon}
                {label}
                {unread && <span aria-hidden className="ml-auto size-2 rounded-full bg-primary" />}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem onClick={() => setCustomizing(true)}>
              <SlidersHorizontalIcon />
              <T>Customize</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
      <Menu open={customizing} onOpenChange={setCustomizing}>
        <MenuPopup anchor={group} side="top" align="start">
          <SidebarNavigationItems />
        </MenuPopup>
      </Menu>
    </li>
  );
}

// Rem units. A tool is 1.75 plus a 0.25 gap. Groups have 0.75 between them.
// Reserve Update even when hidden so it never displaces a shortcut when it appears.
const GROUP_GAP = 0.75;
const TOOL_GAP = 0.25;
const TOOL_PITCH = 1.75 + TOOL_GAP;
const BACK_WIDTH = 5;
const UPDATE_WIDTH = 2;
const UNDO_WIDTH = 1.5;

const SidebarUtilityMenu = memo(function SidebarUtilityMenu({
  contentRef,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
}) {
  const [rowWidth, setRowWidth] = useState(Infinity);
  const observeRow = (row: HTMLUListElement) =>
    observeResize(row, ([entry]) => {
      if (!entry) return;
      const rem = Number.parseFloat(getComputedStyle(row.ownerDocument.documentElement).fontSize);
      setRowWidth(entry.contentRect.width / rem);
    });
  const hasUndo = useThreadUndoNotice((state) => state.notice !== null);
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const isWrappedUnopened = useWrappedUnopened();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const devicesSupported = useDevicesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const links = useSidebarLinks();
  const profileCount = usePrimarySettings((settings) => settings.accountProfiles.length);
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleDevicesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/devices" });
  };

  const handleUsageClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/usage" });
  };

  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  const actions = {
    settings: handleSettingsClick,
    devices: devicesSupported ? handleDevicesClick : null,
    pullRequests: pullRequestsSupported ? handlePullRequestsClick : null,
    issues: issuesSupported ? handleIssuesClick : null,
    usage: handleUsageClick,
    wrapped: handleWrappedClick,
  };
  const tools: Utility[] = [];
  let hiddenSettings: Utility | null = null;
  for (const entry of SIDEBAR_NAVIGATION_ENTRIES) {
    const onClick = actions[entry];
    if (!onClick) continue;
    const { Icon, label } = links[entry];
    const tool = {
      icon: <Icon />,
      label,
      onClick,
      unread: entry === "wrapped" && isWrappedUnopened,
    };
    if (!hiddenEntries.includes(entry)) tools.push(tool);
    // Keep a path back to settings even if every shortcut is hidden.
    else if (entry === "settings") hiddenSettings = tool;
  }

  const available = rowWidth - UPDATE_WIDTH - GROUP_GAP - (hasUndo ? UNDO_WIDTH + GROUP_GAP : 0);
  // Keep both profiles one click away when four tools (including More) still fit.
  const toolWidth = (count: number) => count * TOOL_PITCH - TOOL_GAP;
  const reservePair = profileCount === 2 && available >= toolWidth(4) + GROUP_GAP + 3.5;
  const reservedProfiles = profileCount === 0 ? 0 : GROUP_GAP + (reservePair ? 3.5 : 2);
  const slots = Math.max(1, Math.floor((available - reservedProfiles + TOOL_GAP) / TOOL_PITCH));
  const profileWidth =
    available -
    GROUP_GAP -
    (isOnUtilityPage
      ? BACK_WIDTH
      : toolWidth(Math.min(slots, tools.length + (hiddenSettings ? 1 : 0))));

  return (
    <ul
      ref={observeRow}
      className="flex w-full min-w-0 items-center gap-3 [&>.flex-1.min-w-0:not([inert])]:min-w-6 [&>[inert]]:-ml-3"
    >
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <SidebarUtilities items={tools} slots={slots} hiddenSettings={hiddenSettings} />
      )}
      <SidebarAccountProfileToggle contentRef={contentRef} availableWidth={profileWidth} />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </ul>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  contentRef,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
}) {
  return (
    <SidebarFooter>
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <DesktopUpdateBanner />
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarComputerPreview />
        <SidebarHostPressureWarning />
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
        <SidebarYearReviewNudge />
      </div>
      <SidebarUtilityMenu contentRef={contentRef} />
    </SidebarFooter>
  );
});
