import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { MonitorIcon } from "lucide-react";

import { useComputerUseActivity } from "../../hooks/useComputerUseActivity";
import { desktopSnapShotAtom } from "../../state/desktopSnapShot";
import { ComputerUseSetupButton } from "../ComputerUseSetupButton";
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

function SetupBanner({ dismiss }: { dismiss: () => void }) {
  const gt = useGT();
  const { state } = useAtomValue(desktopSnapShotAtom);
  if (state?.macPermissions?.accessibility) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="info">
        <ComposerBanner.Row layout="wrap-actions">
          <ComposerBanner.Icon>
            <MonitorIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content role="status">
            <T>Computer use needs Accessibility</T>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComputerUseSetupButton size="xs" />
            <ComposerBanner.Dismiss aria-label={gt`Dismiss`} onClick={dismiss} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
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
  const [activity, setActivity] = useComputerUseActivity();

  const [blockedThread, setBlockedThread] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop reports denied starts only, never a grant
  useEffect(() => window.desktopBridge?.onComputerUseSetupNeeded?.(setBlockedThread), []);

  const shown =
    activity !== null && activeThreadId !== null && activity.threadId === activeThreadId
      ? activity
      : null;
  if (shown === null) {
    return blockedThread && blockedThread === activeThreadId ? (
      <SetupBanner dismiss={() => setBlockedThread(null)} />
    ) : null;
  }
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
