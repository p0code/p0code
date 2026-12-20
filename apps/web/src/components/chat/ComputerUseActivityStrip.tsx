import type { DesktopComputerUseActivity } from "@t3tools/contracts";
import { T } from "gt-react";
import { MonitorIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

function ActivityIcon() {
  return (
    <span aria-hidden className="relative flex items-center justify-center">
      <MonitorIcon />
      <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-info ring-1 ring-background motion-safe:animate-status-pulse" />
    </span>
  );
}

/**
 * The desktop's active computer-use session for this thread, tucked above the composer.
 * The bridge holds one session globally, so another thread's activity stays hidden here.
 */
export function ComputerUseActivityStrip({
  activeThreadId,
}: {
  readonly activeThreadId: string | null;
}) {
  const [activity, setActivity] = useState<DesktopComputerUseActivity | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- desktop IPC reports the active computer-use session and clears it when revoked
  useEffect(() => {
    const subscribe = window.desktopBridge?.onComputerUseActivity;
    if (!subscribe) return;
    return subscribe((next) => {
      setActivity((current) => {
        if (next === null) return current === null ? current : null;
        return current !== null &&
          current.threadId === next.threadId &&
          current.title === next.title &&
          current.action === next.action
          ? current
          : next;
      });
    });
  }, []);

  const shown =
    activity !== null && activeThreadId !== null && activity.threadId === activeThreadId
      ? activity
      : null;
  if (shown === null) return null;
  const stop = () => {
    const threadId = shown.threadId;
    window.desktopBridge?.stopComputerUse?.(threadId);
    setActivity((current) => (current?.threadId === threadId ? null : current));
  };

  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root data-computer-use-activity="true" variant="info">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <ActivityIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content role="status" className="gap-1.5">
            <span className="min-w-0 truncate font-medium">{shown.title}</span>
            <ComposerBanner.Separator />
            <span className="min-w-0 grow truncate text-muted-foreground">{shown.action}</span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button size="xs" variant="ghost-destructive" onClick={stop}>
              <T>Stop</T>
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
