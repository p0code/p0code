import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  PLUGIN_SETTINGS_ACTIONS,
  type PluginManifest,
  PluginSettingValues,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";

const decodeValues = Schema.decodeUnknownOption(PluginSettingValues);

export function PluginSettingsPanel({
  environmentId,
  manifest,
}: {
  readonly environmentId: EnvironmentId;
  readonly manifest: PluginManifest;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.pluginsInvoke.permissionAtom(environmentId));
  const invoke = useAtomCommand(serverEnvironment.pluginsInvoke);
  const [values, setValues] = useState<typeof PluginSettingValues.Type | null>(null);
  const [busy, setBusy] = useState(true);
  const settings = manifest.settings ?? [];

  const request = async (change?: { key: string; value: boolean }) => {
    const result = await invoke({
      environmentId,
      input: {
        pluginId: manifest.id,
        action: change ? PLUGIN_SETTINGS_ACTIONS.set : PLUGIN_SETTINGS_ACTIONS.get,
        input: change ?? {},
      },
    });
    const saved = result._tag === "Success" ? Option.getOrNull(decodeValues(result.value)) : null;
    return saved && settings.every(({ key }) => Object.hasOwn(saved, key)) ? saved : null;
  };
  const changeSetting = (change?: { key: string; value: boolean }) => {
    setBusy(true);
    void request(change).then((saved) => {
      setValues(saved);
      setBusy(false);
    });
  };
  const load = useEffectEvent(() => request());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The plugin owns these values and only exposes them through actions.
  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void load().then((saved) => {
      if (active) {
        setValues(saved);
        setBusy(false);
      }
    });
    return () => {
      active = false;
    };
  }, [canManage]);

  if (!canManage) return null;
  if (!values) {
    return busy ? (
      <span role="status">{gt`Loading…`}</span>
    ) : (
      <div role="alert" className="flex items-center justify-between gap-2">
        {gt`Something went wrong.`}
        <Button size="sm" variant="outline" onClick={() => changeSetting()}>
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  return settings.map(({ key, label, description }) => (
    <SettingsRow
      key={key}
      title={label}
      description={description}
      control={
        <Switch
          aria-label={label}
          checked={values[key]}
          disabled={busy || (manifest.id === "instabox" && values.canSwitch === false)}
          onCheckedChange={(value) => changeSetting({ key, value })}
        />
      }
    />
  ));
}
