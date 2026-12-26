import type { PluginManifest } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { PluginPermissionList } from "./PluginRow";

/** The one consent dialog every install path shows before plugin code can run. */
export function PluginConsentDialog({
  manifest,
  source,
  open,
  busy,
  allowed,
  error,
  onKeepStaged,
  onConfirm,
}: {
  readonly manifest: PluginManifest | null;
  /** Where this version came from, shown because an update can come from somewhere new. */
  readonly source?: string | undefined;
  readonly open: boolean;
  readonly busy: boolean;
  readonly allowed: boolean;
  readonly error: string | null;
  readonly onKeepStaged: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onKeepStaged();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Review plugin capabilities</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Plugins run inside the p0code server with your account's access to files, network and
              credentials. Capabilities are declarations, and only some are enforced. Activate only
              plugins you trust.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {manifest ? (
            <div className="space-y-3 text-sm">
              <div>
                <p className="font-medium wrap-anywhere">{manifest.name}</p>
                <p className="font-mono text-xs wrap-anywhere text-muted-foreground">
                  {manifest.id} · {manifest.version}
                </p>
              </div>
              {source ? (
                <p className="break-all">
                  <T>
                    Source: <Var>{source}</Var>
                  </T>
                </p>
              ) : null}
              <p>{manifest.description}</p>
              <p>
                <T>
                  External services:{" "}
                  <Var>{manifest.externalServices.join(", ") || gt`None declared`}</Var>
                </T>
              </p>
              <PluginPermissionList capabilities={manifest.capabilities} />
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onKeepStaged}>
            <T>Keep staged</T>
          </Button>
          <Button disabled={!allowed || busy || !manifest} onClick={onConfirm}>
            <T>Confirm and activate</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
