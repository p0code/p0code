import type { EnvironmentId, PluginInfo } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { pluginInstallError } from "./pluginInstall.logic";
import { PLUGIN_PANELS } from "./pluginPanels";
import { PluginPermissionList, TestVmGuide } from "./PluginRow";
import { MultiRegionSetup } from "./MultiRegionSetup";

/** Bundled plugins have no install step, so this is where someone sees what one may do. */
export function PluginEnableDialog({
  environmentId,
  plugin,
  onClose,
  onEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginInfo | null;
  readonly onClose: () => void;
  readonly onEnabled: (plugin: PluginInfo) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setEnabled = useAtomCommand(serverEnvironment.pluginsSetEnabled, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keeps the text in place while the closed dialog fades out.
  const [shown, setShown] = useState(plugin);
  if (plugin !== null && plugin !== shown) setShown(plugin);
  const close = () => {
    setError(null);
    onClose();
  };
  const turnOn = async (target: PluginInfo) => {
    const pluginId = target.manifest.id;
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { pluginId, enabled: true } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(m(pluginInstallError(Cause.squash(result.cause))));
      return;
    }
    const started = result.value.plugins.find((item) => item.manifest.id === pluginId);
    if (started?.state === "failed") {
      setError(m(pluginInstallError(started.message)));
      return;
    }
    close();
    onEnabled(started ?? target);
  };
  if (shown === null) return null;
  const { manifest } = shown;
  const Disclosure = PLUGIN_PANELS[manifest.id]?.Disclosure;
  return (
    <Dialog
      open={plugin !== null}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Turn on ${{ name: manifest.name }}?`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            {Disclosure ? (
              <Disclosure />
            ) : (
              <p className="text-muted-foreground">{manifest.description}</p>
            )}
            {manifest.id === "multi-region" && shown.origin === "bundled" ? (
              <MultiRegionSetup />
            ) : null}
            {manifest.id === "test-vms" && shown.origin === "bundled" ? <TestVmGuide /> : null}
            <PluginPermissionList
              capabilities={manifest.capabilities}
              externalServices={manifest.externalServices}
            />
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy} onClick={() => void turnOn(shown)}>
            {busy ? <Spinner /> : null}
            <T>Turn on</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
