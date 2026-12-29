import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FolderXIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { usePreparePullRequestThreadAction } from "../../state/sourceControlActions";
import { readThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import {
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  threadWorkspaceDialogAtom,
} from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { ThreadProjectPicker } from "./ThreadProjectPicker";
import { toastManager } from "../ui/toast";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

export function MissingWorkspaceWarning({
  thread,
  path,
  projectRoot,
  pullRequests,
  changeProject,
  canMove,
  checking,
  onCheck,
}: {
  readonly thread: ScopedThreadRef;
  readonly path: string;
  readonly projectRoot: string | null;
  readonly pullRequests: ReadonlyArray<{
    readonly number: number;
    readonly url: string;
    readonly repository: string;
  }>;
  readonly changeProject: boolean;
  readonly canMove: boolean;
  readonly checking: boolean;
  readonly onCheck: () => void;
}) {
  const gt = useGT();
  const prepare = usePreparePullRequestThreadAction({
    environmentId: thread.environmentId,
    cwd: projectRoot,
  });
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canRestore =
    canMove && !changeProject && projectRoot && prepare.isAllowed && pullRequests.length > 0;
  const restore = async (reference: string) => {
    if (!canRestore || restoring || prepare.isPending) return;
    setRestoring(true);
    setError(null);
    try {
      const result = await prepare.run({ reference, mode: "restore" });
      if (result._tag === "Failure") {
        setError(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not restore the pull request.`,
        );
        return;
      }
      const folder = result.value.worktreePath;
      if (!folder || !result.value.isOnPullRequestHead) {
        setError(gt`Could not restore the pull request.`);
        return;
      }
      if (readThreadShell(thread)?.worktreePath !== path) return;
      const moved = await move({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, target: { type: "directory", path: folder } },
      });
      if (moved._tag === "Failure") {
        setError(
          (errorDisplayMessage(squashAtomCommandFailure(moved), m) ??
            gt`Could not change the workspace.`) +
            " " +
            folder,
        );
        return;
      }
      toastManager.add({ type: "success", title: gt`Thread workspace updated` });
    } catch (cause) {
      setError(errorDisplayMessage(cause, m) ?? gt`Could not restore the pull request.`);
    }
  };
  return (
    <div className="chat-content-lane py-3">
      <Alert variant="warning" size="compact" controlAlignment="first-line">
        <FolderXIcon />
        <AlertTitle>
          <T>Workspace folder missing</T>
        </AlertTitle>
        <AlertDescription>
          <code className="break-all">{path}</code>
          {canRestore ? (
            <p>
              <T>
                Restore pushed commits in a new worktree. Local edits cannot be recovered from the
                provider.
              </T>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="break-all">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-1.5">
            {canRestore
              ? pullRequests.map((pr) => (
                  <Button
                    key={pr.url}
                    size="xs"
                    className="max-w-full"
                    title={pr.url}
                    disabled={restoring || prepare.isPending}
                    onClick={() => void restore(pr.url).finally(() => setRestoring(false))}
                  >
                    <span className="truncate">
                      <T>Restore from PR</T> {pullRequests.length > 1 ? pr.repository : ""}#
                      {pr.number}
                    </span>
                  </Button>
                ))
              : null}
            {canMove ? (
              <>
                <Button
                  size="xs"
                  disabled={restoring}
                  variant={canRestore ? "outline" : "default"}
                  onClick={() =>
                    openThreadWorkspaceDialog(
                      thread,
                      changeProject ? "project-directory" : "directory",
                    )
                  }
                >
                  {changeProject ? <T>Change project folder</T> : <T>Choose folder</T>}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={restoring}
                  onClick={() => openThreadWorkspaceDialog(thread, "scratch")}
                >
                  <T>Continue without project</T>
                </Button>
              </>
            ) : null}
            <Button size="xs" variant="ghost" disabled={checking || restoring} onClick={onCheck}>
              {checking ? gt`Checking…` : gt`Check again`}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  const close = () => closeThreadWorkspaceDialog(request);
  const key = scopedThreadKey(request.thread);
  return request.mode === "project" ? (
    <ThreadProjectPicker key={key} thread={request.thread} onClose={close} />
  ) : (
    <ContinueWithoutProjectDialog key={key} thread={request.thread} onClose={close} />
  );
}

function ContinueWithoutProjectDialog(props: {
  readonly thread: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { thread, onClose } = props;
  const gt = useGT();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await move({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, target: { type: "scratch" } },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not change the workspace.`,
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread workspace updated`,
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            <T>Continue without project</T>
          </DialogTitle>
          <DialogDescription>
            <T>This thread will continue in an empty folder. Its conversation stays here.</T>
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <DialogPanel>
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          </DialogPanel>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            <T>Cancel</T>
          </Button>
          <Button onClick={() => void submit()} disabled={pending}>
            {pending ? <T>Saving…</T> : <T>Continue</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
