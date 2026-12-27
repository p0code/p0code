import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import {
  SIDEBAR_NAVIGATION_ENTRIES,
  useHiddenNavigationEntries,
} from "../../hooks/useHiddenNavigationEntries";
import { SidebarNavigationItems } from "../sidebar/SidebarNavigationItems";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SidebarNavigationSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [hidden, setHidden] = useHiddenNavigationEntries();
  const visibleCount = SIDEBAR_NAVIGATION_ENTRIES.filter((entry) => !hidden.includes(entry)).length;
  return (
    <SettingsRow
      {...setting("navigation-entries")}
      devicePreference
      description={
        <T>
          Choose sidebar shortcuts for this device. You can also right-click a shortcut to edit this
          list. If you hide Settings, it moves to More.
        </T>
      }
      resetAction={
        hidden.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Show all navigation entries`}
            onClick={() => setHidden([])}
          />
        ) : null
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-44"
                aria-label={gt`Navigation entries: ${{ enabled: visibleCount }} of ${{ total: SIDEBAR_NAVIGATION_ENTRIES.length }} on`}
              />
            }
          >
            <T>
              <Var>{visibleCount}</Var> of <Var>{SIDEBAR_NAVIGATION_ENTRIES.length}</Var> on
            </T>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <SidebarNavigationItems />
          </MenuPopup>
        </Menu>
      }
    />
  );
}
