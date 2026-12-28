import { NAVIGATION_ENTRY_LABELS } from "@t3tools/client-runtime/navigation-entries";
import { T, useGT, useMessages } from "gt-react";
import { ChartNoAxesColumnIcon, GiftIcon, MonitorSmartphoneIcon, SettingsIcon } from "lucide-react";
import {
  SIDEBAR_NAVIGATION_ENTRIES,
  useHiddenNavigationEntries,
} from "../../hooks/useHiddenNavigationEntries";
import {
  useDevicesSupported,
  useIssuesSupported,
  usePullRequestsSupported,
} from "../../state/environments";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "../ui/menu";

export function useSidebarLinks() {
  const gt = useGT();
  const m = useMessages();
  return {
    settings: { label: gt`Settings`, Icon: SettingsIcon },
    devices: { label: gt`Devices`, Icon: MonitorSmartphoneIcon },
    pullRequests: {
      label: m(NAVIGATION_ENTRY_LABELS.pullRequests),
      Icon: PullRequestGlyph.pullRequest,
    },
    issues: { label: m(NAVIGATION_ENTRY_LABELS.issues), Icon: IssueGlyph.issue },
    usage: { label: m(NAVIGATION_ENTRY_LABELS.usage), Icon: ChartNoAxesColumnIcon },
    wrapped: { label: gt`Wrapped 2026`, Icon: GiftIcon },
  };
}

export function useAvailableSidebarEntries() {
  const supported = {
    settings: true,
    devices: useDevicesSupported(),
    pullRequests: usePullRequestsSupported(),
    issues: useIssuesSupported(),
    usage: true,
    wrapped: true,
  };
  return SIDEBAR_NAVIGATION_ENTRIES.filter((entry) => supported[entry]);
}

export function SidebarNavigationItems() {
  const gt = useGT();
  const available = useAvailableSidebarEntries();
  const links = useSidebarLinks();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>
          <T>Show in sidebar</T>
        </MenuGroupLabel>
        {SIDEBAR_NAVIGATION_ENTRIES.map((entry) => {
          const { Icon, label } = links[entry];
          const supported = available.includes(entry);
          return (
            <MenuCheckboxItem
              key={entry}
              indicatorPlacement="end"
              disabled={!supported}
              checked={!hidden.includes(entry)}
              onCheckedChange={(checked) =>
                setHidden((current) =>
                  checked ? current.filter((value) => value !== entry) : [...current, entry],
                )
              }
            >
              <span className="flex items-center gap-2">
                <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{label}</span>
                {!supported ? <span className="text-xs">{gt`Unavailable`}</span> : null}
              </span>
            </MenuCheckboxItem>
          );
        })}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem disabled={hidden.length === 0} onClick={() => setHidden([])}>
        <T>Reset to default</T>
      </MenuItem>
    </>
  );
}
