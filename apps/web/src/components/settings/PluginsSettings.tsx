import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, PluginInfo } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PuzzleIcon, RocketIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { desktopLocalBackendId } from "../../connection/desktopLocal";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsPageContainer,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { PluginEnableDialog } from "./PluginEnableDialog";
import { PluginInstaller } from "./PluginInstaller";
import { MultiRegionSetup } from "./MultiRegionSetup";
import {
  bundledStatus,
  PluginConfigureButton,
  PluginMessage,
  PluginPermissionList,
  PluginRow,
} from "./PluginRow";
import { PluginSettingsPanel } from "./PluginSettingsPanel";
import { PluginSignInPanel } from "./PluginSignInPanel";
import { PluginShopTab } from "./PluginShopTab";
import { PLUGIN_PANELS, pluginConfiguration } from "./pluginPanels";

export function PluginsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const supported =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.plugins === true;
  return (
    <SettingsPageContainer>
      {supported ? (
        <AuthorizedEnvironmentPlugins
          key={environment.environmentId}
          environmentId={environment.environmentId}
          nativeTarget={desktopLocalBackendId(environment.entry.target)}
        />
      ) : (
        <SettingsSection title={gt`Plugins`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment running this version to manage its plugins.</T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function AuthorizedEnvironmentPlugins({
  environmentId,
  nativeTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly nativeTarget: string | null;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.pluginsSetEnabled.permissionAtom(environmentId));
  if (!canManage) {
    return (
      <SettingsSection title={gt`Plugins`}>
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>Managing plugins requires owner access on this environment.</T>
        </p>
      </SettingsSection>
    );
  }
  return <EnvironmentPlugins environmentId={environmentId} nativeTarget={nativeTarget} />;
}

function EnvironmentPlugins({
  environmentId,
  nativeTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly nativeTarget: string | null;
}) {
  const gt = useGT();
  const snapshot = useEnvironmentQuery(serverEnvironment.plugins({ environmentId, input: {} }));
  const configured = useSettingsScope().environment?.serverConfig?.settings.plugins;
  const navigate = useNavigate();
  const [tab, setTab] = useState<"installed" | "shop">("installed");
  const targetId = useSettingsSearchTargetId();
  const [seenTargetId, setSeenTargetId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  // The page clears the link's hash once it scrolls to the row; the row stays open.
  if (targetId !== seenTargetId) {
    setSeenTargetId(targetId);
    if (targetId?.startsWith("plugin-")) {
      setTab("installed");
      setOpenId(targetId.slice("plugin-".length));
    }
  }
  const installed = useEnvironmentQuery(
    tab === "installed"
      ? serverEnvironment.pluginsInstalledList({ environmentId, input: {} })
      : null,
  );
  const managed = new Set(
    installed.data?.installations.filter((item) => item.versions.length).map((item) => item.id),
  );
  const plugins = snapshot.data?.plugins ?? installed.data?.snapshot.plugins ?? [];
  // A saved off switch still belongs to this machine. Keep direct settings links usable too.
  const bundled = plugins.filter(
    (plugin) =>
      plugin.origin === "bundled" &&
      (plugin.enabled ||
        plugin.state !== "disabled" ||
        plugin.manifest.id === openId ||
        (configured && Object.hasOwn(configured, plugin.manifest.id))),
  );
  const unmanaged = installed.data
    ? plugins.filter((plugin) => plugin.origin === "installed" && !managed.has(plugin.manifest.id))
    : [];
  return (
    <>
      <div className="px-3 sm:px-4">
        <ToggleGroup
          aria-label={gt`Plugins view`}
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            if (next[0] === "installed" || next[0] === "shop") setTab(next[0]);
          }}
        >
          <Toggle value="installed">
            <T>Installed</T>
          </Toggle>
          <Toggle value="shop">
            <T>Shop</T>
          </Toggle>
        </ToggleGroup>
      </div>
      {tab === "installed" ? (
        <>
          <PluginInstaller
            plugins={snapshot.data?.plugins}
            environmentId={environmentId}
            nativeTarget={nativeTarget}
            initialOpenId={openId}
            onBrowse={() => setTab("shop")}
            onChange={snapshot.refresh}
          />
          {snapshot.error && !installed.error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 px-3 text-sm text-destructive sm:px-4"
            >
              {snapshot.error}
              <Button
                size="xs"
                variant="outline"
                disabled={snapshot.isPending}
                onClick={snapshot.refresh}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
          {unmanaged.length > 0 ? (
            <SettingsSection title={gt`Other plugins`}>
              <PluginRows
                environmentId={environmentId}
                plugins={unmanaged}
                openId={openId}
                onOpenIdChange={setOpenId}
              />
            </SettingsSection>
          ) : null}
          {bundled.length > 0 ? (
            <SettingsSection title={gt`Included with p0code`}>
              <PluginRows
                environmentId={environmentId}
                plugins={bundled}
                openId={openId}
                onOpenIdChange={setOpenId}
              />
            </SettingsSection>
          ) : null}
        </>
      ) : (
        <PluginShopTab
          environmentId={environmentId}
          nativeTarget={nativeTarget}
          onChange={snapshot.refresh}
          onManage={(id) =>
            void navigate({
              hash: `plugin-${id}`,
              replace: true,
              resetScroll: false,
              hashScrollIntoView: false,
            })
          }
        />
      )}
    </>
  );
}

/** Plugins without an install record: nothing to update, roll back or remove. */
function PluginRows({
  environmentId,
  plugins,
  openId,
  onOpenIdChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugins: ReadonlyArray<PluginInfo>;
  readonly openId: string | null;
  readonly onOpenIdChange: (id: string | null) => void;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.pluginsSetEnabled.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(serverEnvironment.pluginsSetEnabled);
  const [enabling, setEnabling] = useState<PluginInfo | null>(null);
  return (
    <>
      <div className="divide-y divide-border/50">
        {plugins.map((plugin) => {
          const { manifest } = plugin;
          const status = bundledStatus(plugin);
          const open = openId === manifest.id;
          const Panel = plugin.state === "running" ? PLUGIN_PANELS[manifest.id]?.Panel : undefined;
          return (
            <PluginRow
              key={manifest.id}
              id={manifest.id}
              icon={manifest.capabilities.includes("deploy:provider") ? RocketIcon : PuzzleIcon}
              name={manifest.name}
              status={status}
              meta={<span className="font-mono wrap-anywhere">{manifest.version}</span>}
              description={manifest.description}
              permissions={plugin.enabled ? [] : manifest.capabilities}
              open={open}
              onOpenChange={(next) => onOpenIdChange(next ? manifest.id : null)}
              actions={
                <>
                  {status === "setup" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canManage}
                      aria-label={gt`Set up ${{ name: manifest.name }}`}
                      onClick={() => setEnabling(plugin)}
                    >
                      <T>Set up</T>
                    </Button>
                  ) : plugin.state === "failed" && plugin.enabled ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canManage}
                      aria-label={gt`Retry ${{ name: manifest.name }}`}
                      onClick={() =>
                        void setEnabled({
                          environmentId,
                          input: { pluginId: manifest.id, enabled: true },
                        })
                      }
                    >
                      <T>Retry</T>
                    </Button>
                  ) : null}
                  {open && pluginConfiguration(plugin) === "row" ? null : (
                    <PluginConfigureButton
                      environmentId={environmentId}
                      plugin={plugin}
                      onOpenRow={() => onOpenIdChange(manifest.id)}
                    />
                  )}
                  {status === "setup" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canManage}
                      aria-label={gt`Turn off ${{ name: manifest.name }}`}
                      onClick={() =>
                        void setEnabled({
                          environmentId,
                          input: { pluginId: manifest.id, enabled: false },
                        })
                      }
                    >
                      <T>Turn off</T>
                    </Button>
                  ) : (
                    <Switch
                      checked={plugin.enabled}
                      disabled={!canManage || plugin.state === "starting"}
                      aria-label={manifest.name}
                      onCheckedChange={(enabled) => {
                        if (enabled) setEnabling(plugin);
                        else
                          void setEnabled({
                            environmentId,
                            input: { pluginId: manifest.id, enabled },
                          });
                      }}
                    />
                  )}
                </>
              }
              details={
                <>
                  {manifest.id === "multi-region" && plugin.origin === "bundled" ? (
                    <MultiRegionSetup />
                  ) : null}
                  {plugin.state === "running" && manifest.settings?.length ? (
                    <PluginSettingsPanel
                      key={`settings-${environmentId}-${manifest.version}`}
                      environmentId={environmentId}
                      manifest={manifest}
                    />
                  ) : null}
                  {Panel ? (
                    <Panel environmentId={environmentId} />
                  ) : plugin.state === "running" && manifest.signIn ? (
                    <PluginSignInPanel
                      key={plugin.message ?? ""}
                      environmentId={environmentId}
                      pluginId={manifest.id}
                    />
                  ) : null}
                  <PluginPermissionList
                    capabilities={manifest.capabilities}
                    externalServices={manifest.externalServices}
                  />
                </>
              }
            >
              {open && Panel ? null : <PluginMessage plugin={plugin} />}
            </PluginRow>
          );
        })}
      </div>
      <PluginEnableDialog
        environmentId={environmentId}
        plugin={enabling}
        onClose={() => setEnabling(null)}
        onEnabled={(plugin) => {
          if (pluginConfiguration(plugin) === "row") onOpenIdChange(plugin.manifest.id);
        }}
      />
    </>
  );
}
