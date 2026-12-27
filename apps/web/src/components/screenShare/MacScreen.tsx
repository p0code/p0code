import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import { Monitor } from "lucide-react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { useEnvironmentPresentation } from "~/state/presentation";
import { screenRouteAtom } from "~/state/screenRoute";
import { screenShareSend } from "~/state/screenShare";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

function openViewer(open: () => Promise<void>) {
  void open().catch(() => {
    toastManager.add({ type: "error", title: m(msg("Could not open the screen viewer.")) });
  });
}

/**
 * The way to a remote Mac's physical screen: it opens the desktop share panel as a viewer, and the
 * host still approves the viewer and picks a source there (docs/internals/19_screen-share.md).
 */
export function MacScreen({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const route = useAtomValue(screenRouteAtom(environmentId));
  const allowed = useAtomValue(screenShareSend.permissionAtom(environmentId));
  const name = useEnvironmentPresentation(environmentId).presentation?.entry.target.label ?? "Mac";
  const open = window.desktopBridge?.openScreenShareViewer;

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center-safe gap-3 overflow-y-auto scrollbar-gutter-both p-5 text-sm">
      <Monitor className="size-8 shrink-0 text-muted-foreground opacity-60" />
      {route === "own-mac" ? (
        <p role="status" className="max-w-sm text-center text-muted-foreground">
          {gt`This is the Mac you’re using, so its screen can’t be opened here.`}
        </p>
      ) : !allowed ? (
        <p role="status" className="max-w-sm text-center text-muted-foreground">
          {gt`You don’t have permission to view this Mac’s screen.`}
        </p>
      ) : (
        <>
          <T>
            <h2 className="font-medium">
              View the screen of <Var>{name}</Var>
            </h2>
          </T>
          <p className="max-w-sm text-center text-muted-foreground">
            {gt`This is the Mac’s actual screen, not an agent desktop. Someone at that Mac approves you and picks what to share.`}
          </p>
          <ol className="max-w-sm list-decimal space-y-1 ps-5">
            <li>{gt`Turn on Settings → Labs → Screen sharing for this environment.`}</li>
            <li>{gt`On that Mac, open View → Share computer… and choose Host with sign-in.`}</li>
            <li>{gt`Open the viewer here and enter the share code.`}</li>
          </ol>
          {open ? (
            <Button size="sm" onClick={() => openViewer(open)}>
              <Monitor />
              {gt`Open screen viewer`}
            </Button>
          ) : (
            <p role="status" className="max-w-sm text-center text-muted-foreground">
              {isElectron
                ? gt`Update the p0code desktop app to open the viewer from here.`
                : gt`Open this environment in the p0code desktop app to view its screen.`}
            </p>
          )}
        </>
      )}
    </div>
  );
}
