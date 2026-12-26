import { resolveEventKeys } from "@t3tools/shared/keybindings";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BlocksIcon,
  BotIcon,
  BotMessageSquareIcon,
  CalendarClockIcon,
  createLucideIcon,
  FileDiffIcon,
  FlaskConicalIcon,
  FolderTreeIcon,
  GitBranchIcon,
  GlobeIcon,
  InfoIcon,
  KeyboardIcon,
  KeyRoundIcon,
  MenuIcon,
  MessageSquareTextIcon,
  MessagesSquareIcon,
  MicIcon,
  PaletteIcon,
  PanelsTopLeftIcon,
  PlugIcon,
  RocketIcon,
  SearchIcon,
  ServerIcon,
  Settings2Icon,
  ShieldCheckIcon,
  SmartphoneIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { PickerRowContent } from "../ui/picker-row-content";
import {
  SidebarContent,
  SidebarGroup,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../ui/sidebar";
import { scrollToSettingsTarget } from "./settingsLayout";
import { useSettingsSectionPrefetch } from "./useSettingsSectionPrefetch";
import {
  revealSettingsSearchTarget,
  searchSettings,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  settingsNavGroups,
  settingsSectionDisabledReason,
  type SettingsPath,
  type SettingsSearchItem,
} from "./settingsSearch";
import { handleSettingsSectionKeyDown } from "./settingsSectionNavigation";
import {
  useAvailableSettingsSearchItems,
  useHasPluginsEnvironment,
  useHasSecretProvidersEnvironment,
  useSettingsCatalogUnavailable,
} from "./useAvailableSettingsSearchItems";

const SnapShotIcon = createLucideIcon("snap-shot", [
  [
    "path",
    {
      d: "M8 3H6a3 3 0 0 0-3 3v2M16 3h2a3 3 0 0 1 3 3v2M21 16v2a3 3 0 0 1-3 3h-2M8 21H6a3 3 0 0 1-3-3v-2",
      key: "capture-frame",
    },
  ],
  ["rect", { width: "10", height: "8", x: "7", y: "8", rx: "2", key: "window" }],
  ["circle", { cx: "12", cy: "12", r: "1.5", key: "lens" }],
]);

const SETTINGS_SECTION_ICONS: Readonly<
  Record<SettingsPath, ComponentType<{ className?: string }>>
> = {
  "/settings/general": Settings2Icon,
  "/settings/diagnostics": WrenchIcon,
  "/settings/voice": MicIcon,
  "/settings/appearance": PaletteIcon,
  "/settings/chat": MessageSquareTextIcon,
  "/settings/diffs": FileDiffIcon,
  "/settings/projects": PanelsTopLeftIcon,
  "/settings/keybindings": KeyboardIcon,
  "/settings/snap-shot": SnapShotIcon,
  "/settings/providers": BotIcon,
  "/settings/tools": PlugIcon,
  "/settings/threads": MessagesSquareIcon,
  "/settings/browser": GlobeIcon,
  "/settings/devices": SmartphoneIcon,
  "/settings/scheduled-tasks": CalendarClockIcon,
  "/settings/bots": BotMessageSquareIcon,
  "/settings/source-control": GitBranchIcon,
  "/settings/worktrees": FolderTreeIcon,
  "/settings/connections": ServerIcon,
  "/settings/access": ShieldCheckIcon,
  "/settings/secrets": KeyRoundIcon,
  "/settings/plugins": BlocksIcon,
  "/settings/deploy": RocketIcon,
  "/settings/maintenance": WrenchIcon,
  "/settings/labs": FlaskConicalIcon,
  "/settings/about": InfoIcon,
  "/settings/archived": ArchiveIcon,
};

// Detail pages without a nav entry highlight the page that links to them.
const SETTINGS_DETAIL_PAGE_PARENTS: Readonly<Record<string, SettingsPath>> = {
  "/settings/diagnostics": "/settings/maintenance",
  "/settings/open-source-licenses": "/settings/about",
};

function scrollResultIntoView(row: HTMLElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

function SettingsSectionIcon({ to }: { to: SettingsPath }) {
  const Icon = SETTINGS_SECTION_ICONS[to];
  return <Icon className="size-4 shrink-0 text-(--sidebar-icon-color)" />;
}

export function SettingsSidebarNav({ pathname }: { pathname: string }) {
  const gt = useGT();
  const m = useMessages();
  const navArea = workspaceAreaProps("settings-nav", 0, gt`Settings sections`);
  const navigate = useNavigate();
  const preloadSection = useSettingsSectionPrefetch();
  const currentHash = useLocation({ select: (location) => location.hash });
  const activePath = SETTINGS_DETAIL_PAGE_PARENTS[pathname] ?? pathname;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const isNarrow = useMediaQuery("(width < 48rem)");
  const [compactView, setCompactView] = useState<"sections" | "search" | null>(null);
  const expanded = isNarrow && compactView !== null;
  if (!isNarrow && compactView !== null) setCompactView(null);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [scrollActiveResult, setScrollActiveResult] = useState(true);
  const searchableItems = useAvailableSettingsSearchItems();
  const catalogUnavailable = useSettingsCatalogUnavailable();
  const navGroups = settingsNavGroups(
    useHasSecretProvidersEnvironment(),
    useHasPluginsEnvironment(),
    catalogUnavailable,
    useClientSettings((settings) => settings.botsEnabled),
  );
  const results = searchSettings(query, searchableItems, m);
  const isSearching = query.trim().length > 0;
  const hasResults = results.length > 0;
  const maxResultIndex = Math.max(results.length - 1, 0);
  // Persist the clamp so a shrink-then-recover of results keeps the clamped highlight.
  if (activeResultIndex > maxResultIndex) {
    setScrollActiveResult(true);
    setActiveResultIndex(maxResultIndex);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the find and slash search shortcuts
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const eventKeys = resolveEventKeys(event);
      const isFindShortcut =
        eventKeys.has("f") && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      // Shift is allowed only when the layout types "/" with it (German Shift+7); Shift on
      // the physical Slash key types "?" or "," instead.
      const isSlashShortcut =
        eventKeys.has("/") &&
        (event.key === "/" || !event.shiftKey) &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey;
      if (!isFindShortcut && !isSlashShortcut) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        ((isSlashShortcut &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)) ||
          target.closest(
            '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal]), [data-context-menu="true"], [data-keybinding-capture]',
          ) !== null)
      ) {
        return;
      }

      event.preventDefault();
      if (isNarrow) setCompactView("search");
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isNarrow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the newly visible controls without raising a touch keyboard when browsing
  useEffect(() => {
    if (compactView === "search") searchInputRef.current?.focus();
    if (compactView === "sections") {
      const active = navRef.current?.querySelector<HTMLElement>(
        '[data-settings-section][aria-current="page"]:enabled',
      );
      (active ?? menuButtonRef.current)?.focus();
    }
  }, [compactView]);

  const closeCompactView = () => {
    if (!expanded) return;
    setCompactView(null);
    const trigger = compactView === "sections" ? menuButtonRef : searchButtonRef;
    trigger.current?.focus({ preventScroll: true });
  };

  const handleSectionClick = (to: SettingsPath) => {
    closeCompactView();
    void navigate({
      to,
      hash: "",
      replace: true,
      hashScrollIntoView: false,
    });
  };

  const clearSearch = () => {
    setQuery("");
    setScrollActiveResult(true);
    setActiveResultIndex(0);
  };
  if (isNarrow && query && !expanded) clearSearch();
  const handleSearchResultClick = (item: SettingsSearchItem) => {
    if (settingsSectionDisabledReason(item.to, catalogUnavailable)) return;
    const targetId = item.targetId ?? item.id;
    if (!targetId) return handleSectionClick(item.to);
    closeCompactView();
    revealSettingsSearchTarget(targetId);
    if (pathname === item.to && currentHash.replace(/^#/, "") === targetId) {
      scrollToSettingsTarget(targetId);
      return;
    }
    void navigate({
      to: item.to,
      hash: targetId,
      replace: true,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && (query || event.repeat)) {
      event.preventDefault();
      event.stopPropagation();
      if (query) clearSearch();
      return;
    }
    if (results.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = (activeResultIndex + 1) % results.length;
      setScrollActiveResult(true);
      setActiveResultIndex(next);
      const result = results[next];
      if (result) preloadSection(result.to);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = (activeResultIndex - 1 + results.length) % results.length;
      setScrollActiveResult(true);
      setActiveResultIndex(next);
      const result = results[next];
      if (result) preloadSection(result.to);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = results[activeResultIndex];
      if (result) handleSearchResultClick(result);
    }
  };

  return (
    <nav
      {...navArea}
      ref={navRef}
      role="navigation"
      // Safari and macOS Firefox blur before a clicked button receives its click.
      onMouseDown={(event) => {
        if (expanded && event.target !== searchInputRef.current) event.preventDefault();
      }}
      onBlur={(event) => {
        if (expanded && !event.currentTarget.contains(event.relatedTarget)) {
          setCompactView(null);
        }
      }}
      onKeyDown={(event) => {
        if (
          !expanded ||
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) closeCompactView();
      }}
      className={cn(
        "flex shrink-0 flex-col text-sidebar-foreground md:w-60 md:border-e md:bg-sidebar",
        "max-md:absolute max-md:start-0 max-md:z-10",
        expanded
          ? "max-md:inset-x-0 max-md:bottom-0 max-md:top-(--settings-header-height) max-md:bg-sidebar"
          : "max-md:top-0",
      )}
    >
      <div
        className={cn(
          "flex h-(--settings-header-height) items-center gap-1 ps-1 md:hidden",
          expanded && "absolute bottom-full start-0",
        )}
      >
        <Button
          ref={menuButtonRef}
          size="icon-lg"
          variant="ghost"
          aria-label={gt`Settings sections`}
          aria-expanded={expanded}
          aria-controls="settings-navigation"
          onClick={() => (expanded ? closeCompactView() : setCompactView("sections"))}
        >
          {expanded ? <ArrowLeftIcon className="rtl:rotate-180" /> : <MenuIcon />}
        </Button>
        <Button
          ref={searchButtonRef}
          size="icon-lg"
          variant="ghost"
          aria-label={gt`Search settings`}
          aria-expanded={expanded}
          aria-controls="settings-navigation"
          onClick={() => {
            setCompactView("search");
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          }}
        >
          <SearchIcon />
        </Button>
      </div>
      <div
        id="settings-navigation"
        className={cn("flex min-h-0 flex-1 flex-col", !expanded && "max-md:hidden")}
      >
        <SidebarContent
          fixedHeader={
            <div className="p-2">
              <div className="flex h-8 items-center gap-2 rounded-lg border border-sidebar-border bg-background px-2.5 text-sidebar-foreground focus-within:border-ring focus-within:inset-ring-2 focus-within:inset-ring-ring/25 max-md:h-10">
                <SearchIcon className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
                {/* Native search inputs clear on Escape even during IME composition. */}
                <SidebarInput
                  ref={searchInputRef}
                  nativeInput
                  type="text"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.currentTarget.value);
                    setScrollActiveResult(true);
                    setActiveResultIndex(0);
                  }}
                  onFocus={() => {
                    if (isNarrow && !expanded) setCompactView("search");
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={gt`Search settings`}
                  aria-label={gt`Search settings`}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={isSearching && hasResults}
                  aria-controls={isSearching && hasResults ? "settings-search-results" : undefined}
                  aria-activedescendant={
                    isSearching && results[activeResultIndex]
                      ? `settings-search-result-${results[activeResultIndex].id}`
                      : undefined
                  }
                  className="min-w-0 flex-1"
                />
                {isSearching ? (
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-muted"
                    className="shrink-0"
                    aria-label={gt`Clear settings search`}
                    onClick={() => {
                      clearSearch();
                      searchInputRef.current?.focus();
                    }}
                  >
                    <XIcon className="size-3" />
                  </Button>
                ) : (
                  <span className="max-md:hidden">
                    <Kbd>/</Kbd>
                  </span>
                )}
              </div>
            </div>
          }
        >
          <SidebarGroup
            onClick={(event) => {
              if (
                !isSearching &&
                event.target instanceof Element &&
                !event.target.closest("button")
              )
                closeCompactView();
            }}
          >
            {isSearching && results.length === 0 ? (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                <T>No settings found</T>
              </p>
            ) : null}
            {isSearching ? (
              <SidebarMenu
                id={hasResults ? "settings-search-results" : undefined}
                role={hasResults ? "listbox" : undefined}
                aria-label={hasResults ? gt`Settings search results` : undefined}
              >
                {results.map((item, index) => {
                  const section = SETTINGS_SECTION_LABELS[item.to];
                  const isSection = item.title === section;
                  const disabledReason = settingsSectionDisabledReason(item.to, catalogUnavailable);
                  const group = isSection
                    ? navGroups.find((group) => group.paths.includes(item.to))
                    : null;
                  return (
                    <SidebarMenuItem
                      key={item.id}
                      role="presentation"
                      ref={
                        scrollActiveResult && index === activeResultIndex
                          ? scrollResultIntoView
                          : undefined
                      }
                    >
                      <SidebarMenuButton
                        id={`settings-search-result-${item.id}`}
                        role="option"
                        aria-selected={index === activeResultIndex}
                        disabled={disabledReason !== null}
                        tabIndex={-1}
                        size="sm"
                        isActive={index === activeResultIndex}
                        className="h-auto min-h-11"
                        onMouseMove={() => {
                          setScrollActiveResult(false);
                          setActiveResultIndex(index);
                        }}
                        onPointerEnter={() => preloadSection(item.to)}
                        onClick={() => handleSearchResultClick(item)}
                      >
                        <PickerRowContent
                          icon={<SettingsSectionIcon to={item.to} />}
                          title={
                            <span className="line-clamp-2 whitespace-normal text-sm font-medium text-sidebar-foreground">
                              {m(isSection ? SETTINGS_NAV_LABELS[item.to] : item.title)}
                            </span>
                          }
                          description={
                            <span className="whitespace-normal text-2xs text-sidebar-muted-foreground">
                              {m(disabledReason ?? group?.heading ?? section)}
                            </span>
                          }
                        />
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            ) : (
              <div onKeyDown={handleSettingsSectionKeyDown} className="flex flex-col gap-3 pt-1">
                {navGroups.map((group, index) => (
                  <div key={group.heading} className="flex flex-col gap-1">
                    <h3
                      id={`settings-nav-group-${index}`}
                      className="px-2.5 text-xs font-semibold text-sidebar-muted-foreground"
                    >
                      {m(group.heading)}
                    </h3>
                    {/* The heading stays outside the group it names so NVDA does not read the name twice. */}
                    <div role="group" aria-labelledby={`settings-nav-group-${index}`}>
                      <SidebarMenu>
                        {group.paths.map((to) => {
                          const Icon = SETTINGS_SECTION_ICONS[to];
                          const isActive = activePath === to || activePath.startsWith(`${to}/`);
                          const disabledReason = settingsSectionDisabledReason(
                            to,
                            catalogUnavailable,
                          );
                          return (
                            <SidebarMenuItem
                              key={to}
                              ref={isActive ? scrollResultIntoView : undefined}
                            >
                              <SidebarMenuButton
                                data-settings-section={to}
                                className={cn(
                                  "max-md:min-h-11",
                                  disabledReason !== null && "h-auto",
                                )}
                                aria-current={isActive ? "page" : undefined}
                                aria-disabled={disabledReason === null ? undefined : true}
                                disabled={disabledReason !== null}
                                isActive={isActive}
                                onPointerEnter={() => preloadSection(to)}
                                onFocus={() => preloadSection(to)}
                                onClick={() => handleSectionClick(to)}
                              >
                                <Icon />
                                <span className="min-w-0 flex-1">
                                  <span
                                    className={cn(
                                      "block truncate",
                                      disabledReason === null &&
                                        !isActive &&
                                        "font-normal text-sidebar-foreground/85",
                                    )}
                                  >
                                    {m(SETTINGS_NAV_LABELS[to])}
                                  </span>
                                  {disabledReason === null ? null : (
                                    <span className="block whitespace-normal text-2xs text-sidebar-muted-foreground">
                                      {m(disabledReason)}
                                    </span>
                                  )}
                                </span>
                              </SidebarMenuButton>
                            </SidebarMenuItem>
                          );
                        })}
                      </SidebarMenu>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SidebarGroup>
        </SidebarContent>
      </div>
    </nav>
  );
}
