import { useAtomValue } from "@effect/atom-react";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type EnvironmentId,
  type PluginInfo,
  type PluginInstallRecord,
  type PluginManifest,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { readLocalApi } from "../../localApi";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";
import { folderDropTarget, resolveLocalFilePath } from "../chat/folderDrop";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PlusIcon, RefreshCwIcon, UploadIcon } from "lucide-react";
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
  isPluginAlreadyUpToDate,
  pluginInstallError,
  pluginUpload,
  validGithubInput,
} from "./pluginInstall.logic";

export function PluginInstaller({
  environmentId,
  nativeTarget = null,
  plugins,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugins?: readonly PluginInfo[] | undefined;
  readonly nativeTarget?: string | null;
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
  const [mode, setMode] = useState<"closed" | "github" | "local">("closed");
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
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  /** Whether the server reads this computer's disk, so it can be given a path. */
  const serverSeesLocalPaths = () =>
    window.desktopBridge !== undefined &&
    folderDropTarget({
      localEnvironmentDisabled: isLocalEnvironmentDisabled(),
      environmentId,
      primaryEnvironmentId,
      connection: readPreparedConnection(environmentId),
      isDesktopRenderer: true,
      primaryRunsInWsl: window.desktopBridge
        .getLocalEnvironmentBootstraps()
        .some(
          (bootstrap) =>
            bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID &&
            typeof bootstrap.runningDistro === "string",
        ),
    }) === "local";
  const sourceText = (record: PluginInstallRecord, version: string) => {
    const origin = record.versions.find((item) => item.version === version)?.source;
    if (origin?.kind === "github") return origin.url;
    if (origin?.kind === "catalog") return gt`Plugin shop`;
    return origin?.path || gt`Uploaded file`;
  };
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
  const addGithub = async () => {
    if (!validGithubInput(source.trim())) {
      setError(m(pluginInstallError("Bad URL")));
      return;
    }
    if (
      await run(() =>
        updateId
          ? update({ environmentId, input: { id: updateId, source: source.trim() } })
          : install({ environmentId, input: { source: source.trim() } }),
      )
    )
      setMode("closed");
  };
  /** `target` is the plugin being updated, or null to add one; never read from state at drop time. */
  const upload = async (files: FileList | null, target: string | null) => {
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
    if (
      await run(() =>
        target
          ? update({ environmentId, input: { ...input, id: target } })
          : install({ environmentId, input }),
      )
    )
      setMode("closed");
  };
  const addPath = (path: string, target: string | null) =>
    run(() =>
      target
        ? update({ environmentId, input: { id: target, source: path } })
        : install({ environmentId, input: { source: path } }),
    );
  const pickFolder = async () => {
    const api = readLocalApi();
    if (!window.desktopBridge || !api || (!nativeTarget && !serverSeesLocalPaths())) {
      folder.current?.click();
      return;
    }
    const path = await api.dialogs
      .pickFolder(nativeTarget ? { targetEnvironmentId: nativeTarget } : undefined)
      .catch(() => null);
    if (path && (await addPath(path, updateId))) setMode("closed");
  };
  // The dialogs show their own status and errors.
  const dialogOpen = mode !== "closed" || review !== null || removing !== null;
  const drop = async (transfer: DataTransfer) => {
    const files = Array.from(transfer.files);
    if (!files.length) return;
    const isFolder = Array.from(transfer.items).some(
      (item) => item.webkitGetAsEntry?.()?.isDirectory === true,
    );
    // A folder or one archive: hand over its path, so the server can also build source folders.
    if (files.length === 1 && serverSeesLocalPaths()) {
      const path = resolveLocalFilePath(files[0]!, window.desktopBridge?.getPathForFile);
      if (path && (isFolder || /\.(zip|tgz|tar\.gz)$/i.test(path))) {
        await addPath(path, null);
        return;
      }
    }
    if (isFolder) {
      setError(
        gt`Folders can only be dropped into the desktop app on the server's computer. Drop a .zip or .tgz instead.`,
      );
      return;
    }
    await upload(transfer.files, null);
  };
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
            <div className="flex items-center gap-1.5">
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
              <Button
                size="sm"
                disabled={!allowed || busy}
                onClick={() => {
                  setError(null);
                  setUpdateId(null);
                  setSource("");
                  setMode("github");
                }}
              >
                <PlusIcon aria-hidden />
                <T>Add plugin</T>
              </Button>
            </div>
          }
        >
          <div className="space-y-4 px-4 py-3 text-sm">
            {installations.error ? (
              <p role="alert">
                {m(pluginInstallError(installations.failure ?? installations.error))}
              </p>
            ) : null}
            {error && !dialogOpen ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
            {notice && !dialogOpen ? (
              <p role="status" className="text-muted-foreground">
                {notice}
              </p>
            ) : null}
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <UploadIcon aria-hidden className="size-3.5 shrink-0" />
              <T>Drop a plugin folder or .zip here to add it.</T>
            </p>
            {busy && !dialogOpen ? (
              <p role="status">
                <T>Working…</T>
              </p>
            ) : null}

            {installed ? (
              <InstalledPluginsList
                environmentId={environmentId}
                data={installed}
                plugins={plugins ?? installed.snapshot.plugins}
                catalog={shopState.data}
                catalogError={shopState.error !== null}
                disabled={!allowed || busy}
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
              <p role="status">
                <T>Loading plugins…</T>
              </p>
            ) : null}
          </div>
        </SettingsSection>
      </div>
      <Dialog
        open={mode !== "closed"}
        onOpenChange={(open) => {
          if (!open && !busy) setMode("closed");
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{updateId ? <T>Update</T> : <T>Add plugin</T>}</DialogTitle>
            <DialogDescription>
              <T>
                Choose a plugin. Source is built on the server, which can take a few minutes. You
                will review its capabilities before activation.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={mode === "github" ? "default" : "outline"}
                disabled={busy}
                onClick={() => setMode("github")}
              >
                <T>GitHub URL</T>
              </Button>
              <Button
                size="sm"
                variant={mode === "local" ? "default" : "outline"}
                disabled={busy}
                onClick={() => setMode("local")}
              >
                <T>Local folder or file</T>
              </Button>
            </div>
            {mode === "github" ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addGithub();
                }}
              >
                <Input
                  aria-label={gt`GitHub URL`}
                  placeholder="owner/repo@tag"
                  value={source}
                  onChange={(event) => setSource(event.target.value)}
                  disabled={busy}
                />
                <Button type="submit" disabled={!allowed || busy || !source.trim()}>
                  {updateId ? <T>Update</T> : <T>Install</T>}
                </Button>
              </form>
            ) : null}
            {mode === "local" ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  <T>
                    Choose a plugin folder, or upload a .zip or .tgz. Source folders build only when
                    picked from the server's computer. Uploaded files are sent to the selected
                    server.
                  </T>
                </p>
                <div className="flex gap-2">
                  <Button disabled={!allowed || busy} onClick={() => void pickFolder()}>
                    <T>Choose folder</T>
                  </Button>
                  <Button
                    variant="outline"
                    disabled={!allowed || busy}
                    onClick={() => file.current?.click()}
                  >
                    <T>Choose files</T>
                  </Button>
                </div>
                <input
                  hidden
                  ref={file}
                  type="file"
                  multiple
                  accept=".zip,.tgz,.gz,.json,.mjs"
                  aria-label={gt`Plugin files`}
                  onChange={(event) => {
                    void upload(event.target.files, updateId);
                    event.target.value = "";
                  }}
                />
                <input
                  hidden
                  ref={folder}
                  type="file"
                  multiple
                  {...{ webkitdirectory: "" }}
                  aria-label={gt`Plugin folder`}
                  onChange={(event) => {
                    void upload(event.target.files, updateId);
                    event.target.value = "";
                  }}
                />
              </div>
            ) : null}
            {busy ? (
              <p role="status">
                <T>Working…</T>
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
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
