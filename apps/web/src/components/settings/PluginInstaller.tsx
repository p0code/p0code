import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  PluginInfo,
  PluginInstallRecord,
  PluginManifest,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { resolveLocalFilePath } from "../chat/folderDrop";
import { Button } from "../ui/button";
import { RefreshCwIcon } from "lucide-react";
import { InstalledPluginsList } from "./InstalledPluginsList";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
} from "../ui/dialog";
import { SettingsSection } from "./settingsLayout";
import { PluginConsentDialog } from "./PluginConsentDialog";
import {
  PluginSourceDialog,
  serverSeesLocalPaths,
  usePluginSourceText,
  type PluginSourceMode,
} from "./PluginSourceDialog";
import { isPluginAlreadyUpToDate, pluginInstallError, pluginUpload } from "./pluginInstall.logic";

export function PluginInstaller({
  environmentId,
  nativeTarget = null,
  plugins,
  initialOpenId,
  onBrowse,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugins?: readonly PluginInfo[] | undefined;
  readonly nativeTarget?: string | null;
  readonly initialOpenId?: string | null;
  readonly onBrowse?: () => void;
  readonly onChange?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(serverEnvironment.pluginsInstall.permissionAtom(environmentId));
  const installations = useEnvironmentQuery(
    allowed ? serverEnvironment.pluginsInstalledList({ environmentId, input: {} }) : null,
  );
  const installed = installations.data;
  // The catalog knows whether a newer compatible release exists; without it every row offered Update.
  const shopState = useEnvironmentQuery(
    allowed
      ? serverEnvironment.pluginsShopList({ environmentId, input: { installedOnly: true } })
      : null,
  );
  const install = useAtomCommand(serverEnvironment.pluginsInstall, { reportFailure: false });
  const setEnabled = useAtomCommand(serverEnvironment.pluginsSetEnabled, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.pluginsUpdate, { reportFailure: false });
  const shopUpdate = useAtomCommand(serverEnvironment.pluginsShopUpdate, { reportFailure: false });
  const consent = useAtomCommand(serverEnvironment.pluginsConsent, { reportFailure: false });
  const refreshCatalog = useAtomCommand(serverEnvironment.pluginsShopRefresh, {
    reportFailure: false,
  });
  const rollback = useAtomCommand(serverEnvironment.pluginsRollback, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.pluginsRemove, { reportFailure: false });
  const [mode, setMode] = useState<PluginSourceMode>("closed");
  const [updateId, setUpdateId] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The staged manifest and where that version came from, which may differ from the active one. */
  const [review, setReview] = useState<{
    readonly manifest: PluginManifest;
    readonly source: string;
  } | null>(null);
  const [removing, setRemoving] = useState<PluginInstallRecord | null>(null);
  const [purge, setPurge] = useState(false);
  const [dragging, setDragging] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const sourceText = usePluginSourceText();
  const fail = (cause: Cause.Cause<unknown>) => {
    const failure = Cause.squash(cause);
    if (isPluginAlreadyUpToDate(failure)) setNotice(m(pluginInstallError(failure)));
    else setError(m(pluginInstallError(failure)));
  };
  const refresh = () => {
    installations.refresh();
    shopState.refresh();
    onChange?.();
  };
  const run = async (action: () => ReturnType<typeof install>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await action();
    if (result._tag === "Failure") fail(result.cause);
    else {
      const { record, manifest } = result.value;
      if (record.stagedVersion && manifest)
        setReview({ manifest, source: sourceText(record, manifest.version) });
      refresh();
    }
    setBusy(false);
    return result._tag === "Success";
  };
  const uploadDrop = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    const prepared = await pluginUpload(files).then(
      (input) => ({ input, error: null }),
      (cause: unknown) => ({ input: null, error: cause }),
    );
    if (!prepared.input) {
      setError(m(pluginInstallError(prepared.error)));
      setBusy(false);
      return;
    }
    const input = prepared.input;
    await run(() => install({ environmentId, input }));
  };
  const addPath = (path: string) => run(() => install({ environmentId, input: { source: path } }));
  // The dialogs show their own status and errors.
  const dialogOpen = mode !== "closed" || review !== null || removing !== null;
  const drop = async (transfer: DataTransfer) => {
    const files = Array.from(transfer.files);
    if (!files.length) return;
    const isFolder = Array.from(transfer.items).some(
      (item) => item.webkitGetAsEntry?.()?.isDirectory === true,
    );
    // A folder or one archive: hand over its path, so the server can also build source folders.
    if (files.length === 1 && serverSeesLocalPaths(environmentId, primaryEnvironmentId)) {
      const path = resolveLocalFilePath(files[0]!, window.desktopBridge?.getPathForFile);
      if (path && (isFolder || /\.(zip|tgz|tar\.gz)$/i.test(path))) {
        await addPath(path);
        return;
      }
    }
    if (isFolder) {
      setError(
        gt`Folders can only be dropped into the desktop app on the server's computer. Drop a .zip or .tgz instead.`,
      );
      return;
    }
    await uploadDrop(transfer.files);
  };
  const alerts = [
    installations.error ? (
      <div key="query" role="alert" className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-destructive">
          <T>Could not load installed plugins.</T>
        </span>
        <Button
          size="xs"
          variant="outline"
          disabled={installations.isPending || busy}
          onClick={() => {
            installations.refresh();
            onChange?.();
          }}
        >
          <T>Retry</T>
        </Button>
      </div>
    ) : null,
    error && !dialogOpen ? (
      <p key="action" role="alert" className="text-destructive">
        {error}
      </p>
    ) : null,
    notice && !dialogOpen ? (
      <p key="notice" role="status" className="text-muted-foreground">
        {notice}
      </p>
    ) : null,
    busy && !dialogOpen ? (
      <p key="busy" role="status" className="text-muted-foreground">
        <T>Working…</T>
      </p>
    ) : null,
  ].filter((alert) => alert !== null);
  return (
    <>
      <div
        data-testid="plugin-drop-zone"
        className={dragging ? "rounded-lg outline-2 outline-dashed outline-primary" : undefined}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          // Always claim file drags, so a refused drop does not open the file in the window.
          event.preventDefault();
          if (!allowed || busy || dialogOpen) {
            event.dataTransfer.dropEffect = "none";
            return;
          }
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!allowed || busy || dialogOpen) return;
          setError(null);
          void drop(event.dataTransfer);
        }}
      >
        <SettingsSection
          title={gt`Installed plugins`}
          headerAction={
            <Button
              size="icon-sm"
              aria-label={gt`Refresh plugins`}
              title={gt`Refresh plugins`}
              variant="ghost"
              disabled={busy || !allowed}
              onClick={async () => {
                refresh();
                // Re-fetch the catalog too, so a release published in the last few minutes shows.
                // A failed fetch marks the catalog stale, which keeps Update visible.
                setBusy(true);
                setError(null);
                setNotice(null);
                const result = await refreshCatalog({ environmentId, input: {} });
                if (result._tag === "Failure") fail(result.cause);
                shopState.refresh();
                setBusy(false);
              }}
            >
              <RefreshCwIcon
                aria-hidden
                className={busy ? "motion-safe:animate-spin" : undefined}
              />
            </Button>
          }
        >
          {alerts.length > 0 ? (
            <div className="space-y-2 px-3 py-3 text-sm sm:px-4">{alerts}</div>
          ) : null}
          <div className="text-sm">
            {installed ? (
              <InstalledPluginsList
                environmentId={environmentId}
                data={installed}
                plugins={plugins ?? installed.snapshot.plugins}
                catalog={shopState.data}
                catalogError={shopState.error !== null}
                disabled={!allowed || busy}
                initialOpenId={initialOpenId}
                onBrowse={onBrowse}
                sourceText={sourceText}
                onReview={(record, manifest) => {
                  setError(null);
                  setReview({ manifest, source: sourceText(record, manifest.version) });
                }}
                onUpdate={(record, origin) => {
                  setError(null);
                  if (origin.kind === "github") {
                    setUpdateId(record.id);
                    setSource(origin.url);
                    setMode("github");
                  } else if (origin.kind === "local" && !origin.path) {
                    setUpdateId(record.id);
                    setSource("");
                    setMode("local");
                  } else if (origin.kind === "catalog") {
                    void run(() => shopUpdate({ environmentId, input: { id: record.id } }));
                  } else {
                    void run(() => update({ environmentId, input: { id: record.id } }));
                  }
                }}
                onToggle={async (record, enabled) => {
                  setError(null);
                  setNotice(null);
                  setBusy(true);
                  const result = await setEnabled({
                    environmentId,
                    input: { pluginId: record.id, enabled },
                  });
                  if (result._tag === "Failure") fail(result.cause);
                  refresh();
                  setBusy(false);
                }}
                onRollback={(record) =>
                  void run(() => rollback({ environmentId, input: { id: record.id } }))
                }
                onRemove={(record) => {
                  setError(null);
                  setPurge(false);
                  setRemoving(record);
                }}
              />
            ) : installations.isPending ? (
              <p role="status" className="px-3 py-3 text-muted-foreground sm:px-4">
                <T>Loading plugins…</T>
              </p>
            ) : null}
          </div>
        </SettingsSection>
      </div>
      <PluginSourceDialog
        environmentId={environmentId}
        nativeTarget={nativeTarget}
        mode={mode}
        onModeChange={(next) => {
          setMode(next);
          if (next === "closed") {
            setUpdateId(null);
            setError(null);
          }
        }}
        updating={updateId !== null}
        source={source}
        onSourceChange={setSource}
        allowed={allowed}
        busy={busy}
        error={error}
        onError={setError}
        onSubmit={(input) =>
          run(() =>
            updateId
              ? update({ environmentId, input: { ...input, id: updateId } })
              : install({ environmentId, input }),
          )
        }
      />
      <PluginConsentDialog
        manifest={review?.manifest ?? null}
        source={review?.source}
        open={review !== null}
        busy={busy}
        allowed={allowed}
        error={error}
        onKeepStaged={() => {
          if (!busy) setReview(null);
        }}
        onConfirm={() => {
          if (review)
            void run(() =>
              consent({
                environmentId,
                input: {
                  id: review.manifest.id,
                  version: review.manifest.version,
                  capabilities: review.manifest.capabilities,
                },
              }),
            ).then((ok) => {
              if (ok) setReview(null);
            });
        }}
      />
      <Dialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Remove plugin?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Plugin code will be removed. Keep its data and secrets unless you explicitly choose
                to delete them.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={purge}
                onChange={(event) => setPurge(event.target.checked)}
                disabled={busy}
              />
              <T>Also permanently delete plugin data and secrets</T>
            </label>
            {error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setRemoving(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              variant="destructive"
              disabled={!allowed || busy || !removing}
              onClick={() => {
                if (removing)
                  void run(() =>
                    remove({ environmentId, input: { id: removing.id, purgeData: purge } }),
                  ).then((ok) => {
                    if (ok) setRemoving(null);
                  });
              }}
            >
              <T>Remove</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
