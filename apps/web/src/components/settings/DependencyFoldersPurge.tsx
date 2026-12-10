import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

/** One click to delete node_modules and build caches across every project on a machine. */
export function DependencyFoldersPurge({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const purge = useAtomCommand(serverEnvironment.purgeDependencyFolders);
  const allowed = useAtomValue(
    serverEnvironment.purgeDependencyFolders.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  if (!allowed) return null;

  const run = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Delete every node_modules, .next, .turbo and .venv folder in your projects and worktrees on ${{ machine: label }}? Dev servers using them stop working until you reinstall.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setPending(true);
    setStatus("");
    const result = await purge({ environmentId, input: {} });
    setPending(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) setStatus(gt`Could not delete dependency folders.`);
      return;
    }
    const { removed, failed, skipped, bytesFreed } = result.value;
    setStatus(
      [
        removed === 0
          ? gt`Nothing to delete.`
          : gt`${plural(
              { count: removed },
              {
                one: part`Deleted ${{ count: removed }} folder and freed ${{ size: formatBytes(bytesFreed) }}.`,
                other: part`Deleted ${{ count: removed }} folders and freed ${{ size: formatBytes(bytesFreed) }}.`,
              },
            )}`,
        skipped > 0 ? gt`Skipped ${{ count: skipped }} still in use.` : "",
        failed > 0 ? gt`${{ count: failed }} could not be deleted.` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  };

  return (
    <SettingsRow
      title={gt`Delete dependency folders`}
      description={
        status ||
        gt`Deletes node_modules, .next, .turbo and .venv in every project and worktree. Folders a running thread or open terminal is using are kept.`
      }
      control={
        <Button variant="outline" size="sm" disabled={pending} onClick={() => void run()}>
          {pending ? gt`Deleting…` : gt`Delete`}
        </Button>
      }
    />
  );
}
