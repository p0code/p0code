import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type EnvironmentId,
  type PluginInstallInput,
  type PluginInstallRecord,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { readLocalApi } from "../../localApi";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";
import { folderDropTarget } from "../chat/folderDrop";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { pluginInstallError, pluginUpload, validGithubInput } from "./pluginInstall.logic";

export type PluginSourceMode = "closed" | "local" | "github";

/** Whether the server reads this computer's disk, so it can be given a path. */
export function serverSeesLocalPaths(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
): boolean {
  return (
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
    }) === "local"
  );
}

export function usePluginSourceText() {
  const gt = useGT();
  return (record: PluginInstallRecord, version: string): string => {
    const origin = record.versions.find((item) => item.version === version)?.source;
    if (origin?.kind === "github") return origin.url;
    if (origin?.kind === "catalog") return gt`Plugin shop`;
    return origin?.path || gt`Uploaded file`;
  };
}

export function PluginSourceDialog({
  environmentId,
  nativeTarget = null,
  mode,
  onModeChange,
  updating = false,
  source,
  onSourceChange,
  allowed,
  busy,
  error,
  onError,
  onSubmit,
}: {
  readonly environmentId: EnvironmentId;
  readonly nativeTarget?: string | null;
  readonly mode: PluginSourceMode;
  readonly onModeChange: (mode: PluginSourceMode) => void;
  readonly updating?: boolean;
  readonly source: string;
  readonly onSourceChange: (source: string) => void;
  readonly allowed: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onError: (error: string | null) => void;
  readonly onSubmit: (input: typeof PluginInstallInput.Type) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const working = busy || preparing;

  const submitGithub = async () => {
    const trimmed = source.trim();
    if (!validGithubInput(trimmed)) {
      onError(m(pluginInstallError("Bad URL")));
      return;
    }
    if (await onSubmit({ source: trimmed })) onModeChange("closed");
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setPreparing(true);
    onError(null);
    const prepared = await pluginUpload(files).then(
      (input) => ({ input, error: null }),
      (cause: unknown) => ({ input: null, error: cause }),
    );
    setPreparing(false);
    if (!prepared.input) {
      onError(m(pluginInstallError(prepared.error)));
      return;
    }
    if (await onSubmit(prepared.input)) onModeChange("closed");
  };

  const pickFolder = async () => {
    const api = readLocalApi();
    if (
      !window.desktopBridge ||
      !api ||
      (!nativeTarget && !serverSeesLocalPaths(environmentId, primaryEnvironmentId))
    ) {
      folder.current?.click();
      return;
    }
    const path = await api.dialogs
      .pickFolder(nativeTarget ? { targetEnvironmentId: nativeTarget } : undefined)
      .catch(() => null);
    if (path && (await onSubmit({ source: path }))) onModeChange("closed");
  };

  return (
    <Dialog
      open={mode !== "closed"}
      onOpenChange={(open) => {
        if (!open && !working) onModeChange("closed");
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{updating ? <T>Update</T> : <T>Add local plugin</T>}</DialogTitle>
          <DialogDescription>
            <T>
              Choose a plugin. Source is built on the server, which can take a few minutes. You will
              review its capabilities before activation.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={mode === "local" ? "default" : "outline"}
              aria-pressed={mode === "local"}
              disabled={working}
              onClick={() => {
                onError(null);
                onModeChange("local");
              }}
            >
              <T>Local folder or file</T>
            </Button>
            <Button
              size="sm"
              variant={mode === "github" ? "default" : "outline"}
              aria-pressed={mode === "github"}
              disabled={working}
              onClick={() => {
                onError(null);
                onModeChange("github");
              }}
            >
              <T>GitHub URL</T>
            </Button>
          </div>
          {mode === "local" ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                <T>
                  Choose a plugin folder, or upload a .zip or .tgz. Source folders build only when
                  picked from the server's computer. Uploaded files are sent to the selected server.
                </T>
              </p>
              <div className="flex gap-2">
                <Button disabled={!allowed || working} onClick={() => void pickFolder()}>
                  <T>Choose folder</T>
                </Button>
                <Button
                  variant="outline"
                  disabled={!allowed || working}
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
                  void uploadFiles(event.target.files);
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
                  void uploadFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </div>
          ) : null}
          {mode === "github" ? (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void submitGithub();
              }}
            >
              <Input
                aria-label={gt`GitHub URL`}
                placeholder="owner/repo@tag"
                value={source}
                onChange={(event) => onSourceChange(event.target.value)}
                disabled={working}
              />
              <Button type="submit" disabled={!allowed || working || !source.trim()}>
                {updating ? <T>Update</T> : <T>Install</T>}
              </Button>
            </form>
          ) : null}
          {working ? (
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
  );
}
