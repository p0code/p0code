import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  DesktopComputerUseActivity,
  DesktopComputerUsePreview,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useParams } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { EyeOffIcon, MonitorIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useState } from "react";

import { useComputerUseActivity } from "../../hooks/useComputerUseActivity";
import { useDescendantSubagentShells } from "../../state/entities";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../../threadRoutes";
import { useSidebarMobile, useSidebarVisibility } from "../ui/sidebar";

/** The app window the open thread, or one of its subagents, controls on this computer. */
export const SidebarComputerPreview = memo(function SidebarComputerPreview() {
  const [activity] = useComputerUseActivity();
  const visible = useSidebarVisibility();
  const platform = window.desktopBridge?.getClientPlatform?.();
  if (activity === null || !visible || (platform !== "darwin" && platform !== "win32")) return null;
  return <ActivePreview activity={activity} />;
});

function ActivePreview({ activity }: { readonly activity: DesktopComputerUseActivity }) {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const threadId = useParams({ strict: false, select: (params) => params.threadId });
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const openThread = resolveThreadRouteRef({ environmentId, threadId });
  const localThread = openThread?.environmentId === localEnvironmentId ? openThread : null;
  const subagents = useDescendantSubagentShells(localThread);
  if (localThread === null) return null;
  if (activity.threadId === localThread.threadId)
    return <PreviewCard key={activity.threadId} activity={activity} />;
  const subagent = subagents.find((thread) => thread.id === activity.threadId);
  if (subagent === undefined) return null;
  return (
    <PreviewCard
      key={subagent.id}
      activity={activity}
      subagent={{
        title: subagent.title,
        ref: scopeThreadRef(localThread.environmentId, subagent.id),
      }}
    />
  );
}

function PreviewCard({
  activity,
  subagent,
}: {
  readonly activity: DesktopComputerUseActivity;
  readonly subagent?: { readonly title: string; readonly ref: ScopedThreadRef };
}) {
  const gt = useGT();
  const { threadId, title } = activity;
  const [{ preview, framed }, setState] = useState<{
    readonly preview: DesktopComputerUsePreview | null;
    // Once a picture has shown, the frame stays so hiding it does not move the thread list.
    readonly framed: boolean;
  }>({ preview: null, framed: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- desktop IPC captures only while this thread's preview is on screen
  useEffect(
    () =>
      window.desktopBridge?.watchComputerUsePreview?.(threadId, (next) =>
        setState((current) => ({
          preview: next,
          framed: current.framed || next?.status === "live",
        })),
      ),
    [threadId],
  );

  const hidden = preview?.status === "private";
  const reason =
    preview === null || preview.status === "live" ? null : hidden ? (
      <T>Private content hidden</T>
    ) : (
      <T>Preview unavailable</T>
    );
  const StatusIcon = hidden ? EyeOffIcon : MonitorIcon;
  const CaptionIcon = framed ? MonitorIcon : StatusIcon;

  return (
    <CardShell subagent={subagent}>
      {framed ? (
        <div className="flex aspect-video items-center justify-center border-b border-border/60 bg-muted/40">
          {preview?.status === "live" ? (
            <img
              alt={gt`Live preview of ${{ title }}`}
              className="size-full object-contain select-none"
              draggable={false}
              src={preview.image}
            />
          ) : (
            <span className="flex items-center gap-1.5 px-3 text-2xs text-muted-foreground">
              <StatusIcon aria-hidden className="size-3 shrink-0" />
              {reason}
            </span>
          )}
        </div>
      ) : null}
      <div className="flex min-w-0 items-start gap-2 px-2.5 py-2">
        <CaptionIcon aria-hidden className="mt-px size-3.5 shrink-0 text-info" />
        <div className="min-w-0 flex-1 text-2xs text-muted-foreground">
          <p className="truncate text-xs font-medium text-foreground">{title}</p>
          {subagent ? <p className="truncate">{subagent.title}</p> : null}
          <p className="truncate">{activity.action}</p>
          {!framed && reason ? <p className="truncate">{reason}</p> : null}
        </div>
      </div>
    </CardShell>
  );
}

const CARD_CLASS_NAME =
  "mx-(--sidebar-row-content-inset) block shrink-0 overflow-hidden rounded-lg border border-border/70 bg-card text-left";

function CardShell({
  subagent,
  children,
}: {
  readonly subagent: { readonly ref: ScopedThreadRef } | undefined;
  readonly children: ReactNode;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (!subagent)
    return (
      <div className={CARD_CLASS_NAME} data-computer-preview>
        {children}
      </div>
    );
  return (
    <Link
      className={`${CARD_CLASS_NAME} outline-none transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
      data-computer-preview
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      params={buildThreadRouteParams(subagent.ref)}
      to="/$environmentId/$threadId"
    >
      {children}
    </Link>
  );
}
