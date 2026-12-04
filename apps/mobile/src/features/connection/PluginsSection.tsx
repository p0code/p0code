import { useAtomValue } from "@effect/atom-react";
import { AuthRelayConfigureScope, type EnvironmentId, type PluginInfo } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

export function T3ConnectSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(environmentId);
  const canConfigure = useEnvironmentScope(environmentId, AuthRelayConfigureScope);
  const status = useEnvironmentQuery(
    canConfigure && config?.environment.capabilities.t3Connect
      ? serverEnvironment.t3Connect({ environmentId, input: {} })
      : null,
  ).data;
  const invoke = useAtomCommand(serverEnvironment.t3ConnectInvoke);
  if (!status) return null;
  return (
    <SettingsSection title={gt("T3 Connect")}>
      <ListToggleRow
        label={gt("Unofficial T3 Connect bridge")}
        description={status.error ?? status.hostname ?? gt("Manage sign-in from web or desktop.")}
        value={status.enabled}
        onValueChange={(enabled) =>
          void invoke({ environmentId, input: { action: "setEnabled", enabled } })
        }
      />
    </SettingsSection>
  );
}

/** Turns bundled plugins on and off; their own settings live in web and desktop. */
export function PluginsSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(environmentId);
  const canManage = useAtomValue(serverEnvironment.pluginsSetEnabled.permissionAtom(environmentId));
  const supported = config?.environment.capabilities.plugins === true && canManage;
  const snapshot = useEnvironmentQuery(
    supported ? serverEnvironment.plugins({ environmentId, input: {} }) : null,
  );
  const setEnabled = useAtomCommand(serverEnvironment.pluginsSetEnabled);
  if (!supported || !snapshot.data || snapshot.data.plugins.length === 0) return null;
  const describe = (plugin: PluginInfo) => {
    if (plugin.state === "failed" || plugin.state === "running") {
      if (plugin.message) return plugin.message;
    }
    if (plugin.state === "starting") return gt("Starting…");
    return plugin.manifest.description;
  };
  return (
    <SettingsSection title={gt("Plugins")}>
      {snapshot.data.plugins.map((plugin) => (
        <ListToggleRow
          key={plugin.manifest.id}
          label={plugin.manifest.name}
          description={describe(plugin)}
          disabled={!canManage || plugin.state === "starting"}
          value={plugin.enabled}
          onValueChange={(enabled) =>
            void setEnabled({ environmentId, input: { pluginId: plugin.manifest.id, enabled } })
          }
        />
      ))}
    </SettingsSection>
  );
}
