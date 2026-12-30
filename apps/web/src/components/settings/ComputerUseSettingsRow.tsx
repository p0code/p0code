import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { desktopSnapShotAtom } from "../../state/desktopSnapShot";
import { ComputerUseSetupButton } from "../ComputerUseSetupButton";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ComputerUseSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { state } = useAtomValue(desktopSnapShotAtom);
  const allowed = state?.macPermissions?.accessibility;
  return (
    <SettingsRow
      {...setting("computer-use")}
      devicePreference
      description={gt`Allow agents to control an app on this Mac. You still approve each session.`}
      control={
        allowed ? (
          <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CheckIcon aria-hidden className="size-3.5" />
            <T>Accessibility allowed</T>
          </span>
        ) : (
          <ComputerUseSetupButton size="sm" />
        )
      }
    >
      {allowed === false ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Turn on p0code in Accessibility. If it’s missing, drag the app into the list or click
            its icon to show it in Finder. If it’s already on, quit and reopen p0code.
          </T>
        </p>
      ) : null}
    </SettingsRow>
  );
}
