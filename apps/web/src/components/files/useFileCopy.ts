import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { DesktopCopyFileInput, EnvironmentId } from "@t3tools/contracts";
import { fileBasename, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { type M, msg, useMessages } from "gt-react";

import { readHostEnvironmentId } from "~/state/primaryEnvironment";

import { toastManager } from "../ui/toast";
import { useFileUrl } from "./useFileUrl";

/** Only the desktop app can put a file itself on the OS clipboard; a browser tab cannot. */
export function canCopyFiles(): boolean {
  return typeof window !== "undefined" && typeof window.desktopBridge?.copyFile === "function";
}

// Resolving a slow remote file must not overwrite a copy the user made after it.
let latestCopy = 0;

export function beginMediaCopy() {
  const copy = ++latestCopy;
  return () => copy === latestCopy;
}

/** Copies the file and reports it in a toast, at once for a file that has to download first. */
export async function copyFileToClipboard(
  m: M,
  environmentId: EnvironmentId | null,
  source: () => Promise<Omit<DesktopCopyFileInput, "environmentId">>,
): Promise<void> {
  const isCurrent = beginMediaCopy();
  let toast: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (environmentId === null || environmentId !== readHostEnvironmentId()) {
    toast = toastManager.add({
      type: "loading",
      title: m(msg("Downloading file…")),
      description: m(msg("You can paste it when the download finishes.")),
    });
  } else {
    timer = setTimeout(() => {
      if (!isCurrent()) return;
      toast = toastManager.add({ type: "loading", title: m(msg("Copying file…")) });
    }, 300);
  }
  try {
    const file = await source();
    const result = isCurrent()
      ? await window.desktopBridge?.copyFile?.({ ...file, environmentId })
      : "superseded";
    clearTimeout(timer);
    if (result === "superseded") {
      if (toast !== undefined) toastManager.close(toast);
      return;
    }
    if (result !== "copied") {
      throw new Error(
        result === "web-page"
          ? m(msg("This link returned a web page instead of media. Open the original URL."))
          : result === "write-failed"
            ? m(msg("The file could not be saved on this computer. Check its free disk space."))
            : result === "fetch-failed"
              ? m(msg("The file could not be fetched. Check the connection and try again."))
              : m(msg("Please try again.")),
      );
    }
    toastManager.add({
      id: toast,
      type: "success",
      title: m(msg("File copied")),
      description: file.name,
    });
  } catch (cause) {
    clearTimeout(timer);
    if (!isCurrent()) {
      if (toast !== undefined) toastManager.close(toast);
      return;
    }
    toastManager.add({
      id: toast,
      type: "error",
      title: m(msg("Could not copy file")),
      description: errorDisplayMessage(cause, m) ?? m(msg("Please try again.")),
    });
  }
}

/** Null where copying cannot work, so callers hide the action. */
export function useFileCopy(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const fileUrl = useFileUrl(environmentId);
  if (fileUrl === null || !canCopyFiles()) return null;
  return (cwd: string, filePath: string | Promise<string>) =>
    void copyFileToClipboard(m, environmentId, async () => {
      const requested = await filePath;
      const path = resolveWorkspaceFilePath(requested, cwd);
      const url = await fileUrl(cwd, requested);
      return { path, url, name: fileBasename(path) };
    });
}
