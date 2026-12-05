import { T, useGT } from "gt-react";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";
import { TeamEditor } from "./TeamEditor";
import { Button } from "../ui/button";

export function TeamSettingsSection() {
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const { environment, scope } = useSettingsScope();
  return (
    <SettingsSection id="team" title={gt("Team")}>
      <fieldset
        disabled={!environment || scope.kind === "project" || scope.kind === "checkout"}
        className="space-y-3 p-4"
      >
        <p className="text-xs text-muted-foreground">
          <T>
            Default team for threads in this environment. Each thread can use its own team or turn
            it off.
          </T>
        </p>
        <TeamEditor
          team={settings.defaultTeam ?? null}
          onChange={(defaultTeam) => update({ defaultTeam })}
          environmentId={environment?.environmentId ?? null}
          settings={settings}
        />
        {settings.defaultTeam ? (
          <Button variant="outline" size="sm" onClick={() => update({ defaultTeam: null })}>
            <T>Turn off default team</T>
          </Button>
        ) : null}
      </fieldset>
    </SettingsSection>
  );
}
