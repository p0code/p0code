import { useGT } from "gt-react";

import { ScopedSwitch } from "../settings/ScopedSwitch";
import { SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "../settings/useScopedSettings";

/**
 * Labs: authenticated pairing for desktop screen sharing (docs/internals/19_screen-share.md).
 * Off by default. Turning it on lets this environment relay signals between signed-in desktop
 * clients; their existing share panels still approve each viewer and pick what they share.
 */
export function ScreenShareSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("screen-share")}
      settingKeys={["screenShareEnabled"]}
      description={gt`Let signed-in desktop clients pair from View → Share computer… through this environment. You still approve each viewer; manual codes still work. Turning it off ends active pairings.`}
      control={
        <ScopedSwitch
          settingKeys={["screenShareEnabled"]}
          checked={settings.screenShareEnabled}
          onCheckedChange={(checked) => updateSettings({ screenShareEnabled: Boolean(checked) })}
          aria-label={gt`Screen sharing`}
        />
      }
    />
  );
}
