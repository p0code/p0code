import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AgentDesktopInput, AgentScreenResult, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquare, Monitor, MousePointer2, Pause, Play, Power, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { screenRouteAtom } from "~/state/screenRoute";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { DesktopInputSurface, type SendDesktopInput } from "./DesktopInputSurface";
import { MacScreen } from "../screenShare/MacScreen";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

type ReadScreen = (input: AgentDesktopInput, signal: AbortSignal) => Promise<AgentScreenResult>;
type ScreenList = Extract<AgentScreenResult, { status: "ready" }>;
type ViewerProps = { threadRef: ScopedThreadRef; visible: boolean };
type SessionProps = ViewerProps & { read: ReadScreen; control?: SendDesktopInput };
type Status =
  | "opening"
  | "loading"
  | "stopping"
  | "empty"
  | "unavailable"
  | "launchFailed"
  | "stopFailed"
  | "live";

/** The thread's screen surface: a Mac's physical screen, or a Linux machine's isolated desktops. */
export function AgentDesktops(props: ViewerProps) {
  const { environmentId } = props.threadRef;
  const route = useAtomValue(screenRouteAtom(environmentId));
  if (route !== "agent-desktops") return <MacScreen environmentId={environmentId} />;
  return <LinuxDesktops {...props} />;
}

function LinuxDesktops({ threadRef, visible }: ViewerProps) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const allowed = useAtomValue(serverEnvironment.readAgentScreen.permissionAtom(environmentId));
  const request = useAtomCommand(serverEnvironment.readAgentScreen, { reportFailure: false });
  const send = useAtomCommand(serverEnvironment.controlAgentDesktop, { reportFailure: false });
  const control: SendDesktopInput = useStableCallback(async (input, signal) => {
    const result = await send({ environmentId, input }, { signal });
    return result._tag === "Success" && result.value;
  });
  const read: ReadScreen = useStableCallback(
    async (input: AgentDesktopInput, signal: AbortSignal): Promise<AgentScreenResult> => {
      const result = await request({ environmentId, input }, { signal });
      return result._tag === "Success" ? result.value : { status: "unavailable" };
    },
  );
  if (!allowed)
    return (
      <p className="p-4 text-sm text-muted-foreground">{gt`Viewing desktops requires full access to this machine.`}</p>
    );
  return <DesktopViewer threadRef={threadRef} read={read} control={control} visible={visible} />;
}

function subscribeVisibility(update: () => void) {
  document.addEventListener("visibilitychange", update);
  return () => document.removeEventListener("visibilitychange", update);
}

export function DesktopViewer(props: SessionProps) {
  const threadKey = scopedThreadKey(props.threadRef);
  const launchId = useRightPanelStore((state) =>
    state.desktopLaunch?.threadKey === threadKey ? state.desktopLaunch.id : 0,
  );
  return <DesktopSession key={JSON.stringify([threadKey, launchId])} {...props} />;
}

function DesktopSession({ read, control, visible, threadRef }: SessionProps) {
  const gt = useGT();
  const foreground = useSyncExternalStore(subscribeVisibility, () => !document.hidden);
  const [list, setList] = useState<ScreenList>();
  const [selection, setSelection] = useState<{ id?: string }>({});
  const [currentId, setCurrentId] = useState<string>();
  const [frame, setFrame] = useState<Extract<AgentScreenResult, { status: "frame" }>>();
  const image = useRef<HTMLImageElement>(null);
  const [controlling, setControlling] = useState<string>();
  const [inputFailed, setInputFailed] = useState(false);
  const release = useStableCallback((failed: boolean) => {
    setControlling(undefined);
    setInputFailed(failed);
  });
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState<Status>("opening");
  const pending = useRef<AgentDesktopInput | undefined>(undefined);
  const active = visible && foreground && !paused;
  const controlId = active && control ? frame?.controlId : undefined;
  if (controlling && controlling !== controlId) setControlling(undefined);
  const maximized = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).maximized === true,
  );
  const consumeLaunch = useStableCallback(() =>
    useRightPanelStore.getState().consumeDesktopLaunch(threadRef),
  );

  function restart(input: AgentDesktopInput, next: Status) {
    pending.current = input.screenId ? undefined : input;
    release(false);
    setPaused(false);
    setStatus(next);
    setList(undefined);
    setFrame(undefined);
    setSelection(input.screenId ? { id: input.screenId } : {});
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns a cancellable, single-flight polling loop for the visible desktop
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let refreshAt = 0;
    let selected = selection.id;
    let available: ScreenList["screens"] = [];
    let retry = 500;
    let failure: Status | undefined;
    const retryLater = (status: Status) => {
      setFrame(undefined);
      setStatus(status);
      refreshAt = 0;
      timer = window.setTimeout(poll, retry);
      retry = Math.min(5000, retry * 2);
    };
    const poll = async () => {
      if (signal.aborted) return;
      if (Date.now() >= refreshAt || selected === undefined) {
        const input: AgentDesktopInput =
          pending.current ?? (consumeLaunch() ? { launchIfEmpty: true } : {});
        pending.current = undefined;
        const result = await read(input, signal);
        if (signal.aborted) return;
        if (result.status !== "ready") {
          if (input.stopId) failure = "stopFailed";
          else if (result.status === "launchFailed") failure = "launchFailed";
          setList(undefined);
          retryLater(failure ?? "unavailable");
          return;
        }
        setList(result);
        available = result.screens;
        const next = available.find((s) => s.id === selected) ?? available[0];
        if (next?.id !== selected) setFrame(undefined);
        selected = next?.id;
        setCurrentId(selected);
        if (selected === undefined) {
          retryLater(failure ?? "empty");
          return;
        }
        refreshAt = Date.now() + 5000;
      }
      const result = await read({ screenId: selected }, signal);
      if (signal.aborted) return;
      if (result.status === "frame") {
        failure = undefined;
        retry = 500;
        setFrame(result);
        setStatus("live");
        timer = window.setTimeout(poll, 250);
      } else {
        setFrame(undefined);
        available = available.filter((screen) => screen.id !== selected);
        selected = available[0]?.id;
        if (selected !== undefined) {
          setCurrentId(selected);
          setStatus("loading");
          timer = window.setTimeout(poll, 250);
        } else {
          retryLater(result.status === "missing" ? "empty" : "unavailable");
        }
      }
    };
    // Let a discarded mount release its signal before taking a one-shot launch or stop.
    queueMicrotask(() => void poll());
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, read, selection, consumeLaunch]);

  const current = list?.screens.find((s) => s.id === currentId);
  const leaseId = list?.leaseId;
  const loading = status === "opening" || status === "loading" || status === "stopping";
  return (
    <div className="@container/desktop flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-2 text-xs @min-[420px]/desktop:gap-2 @min-[420px]/desktop:px-3">
        {maximized && (
          <Button
            variant="ghost"
            title={gt`Return to chat`}
            aria-label={gt`Return to chat`}
            size="sm"
            onClick={() => useRightPanelStore.getState().setMaximized(threadRef, false)}
          >
            <MessageSquare />
            <span className="hidden @min-[560px]/desktop:inline">{gt`Return to chat`}</span>
          </Button>
        )}
        <Monitor className="hidden size-4 shrink-0 text-muted-foreground @min-[420px]/desktop:block" />
        {current && list ? (
          <select
            aria-label={gt`Desktops`}
            className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2"
            value={current.id}
            onChange={(event) => restart({ screenId: event.target.value }, "loading")}
          >
            {list.screens.map(({ id, label }) => (
              <option key={id} value={id}>
                {id === "0" ? null : `${id} · `}
                {label || gt`Desktop`}
              </option>
            ))}
          </select>
        ) : (
          <span className="flex-1">{gt`Desktops`}</span>
        )}
        {controlId ? (
          <Button
            variant={controlling ? "default" : "outline"}
            size="sm"
            aria-label={controlling ? gt`Stop control` : gt`Control`}
            aria-pressed={!!controlling}
            title={
              controlling
                ? gt`Press Escape to stop control`
                : gt`Control this desktop with your mouse and keyboard`
            }
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setInputFailed(false);
              setControlling(controlling ? undefined : controlId);
            }}
          >
            <MousePointer2 />
            {controlling ? (
              <span className="hidden @min-[420px]/desktop:inline">{gt`Stop control`}</span>
            ) : (
              gt`Control`
            )}
            {controlling && (
              <kbd aria-hidden="true" className="text-xs opacity-80">
                Esc
              </kbd>
            )}
          </Button>
        ) : (
          <span className="shrink-0 text-muted-foreground">{gt`View only`}</span>
        )}
        {frame && (
          <Button
            title={paused ? gt`Resume` : gt`Pause`}
            aria-label={paused ? gt`Resume` : gt`Pause`}
            variant="ghost"
            size="icon-sm"
            onClick={() => setPaused(!paused)}
          >
            {paused ? <Play /> : <Pause />}
          </Button>
        )}
        {current && list?.ownedScreenId === current.id && leaseId && (
          <StopDesktop
            key={leaseId}
            onStop={() => restart({ stopId: current.id, leaseId }, "stopping")}
          />
        )}
      </div>
      {inputFailed && (
        <p
          role="alert"
          className="border-b px-3 py-2 text-xs text-destructive"
        >{gt`Control stopped. Check that the desktop is running and xdotool is installed.`}</p>
      )}
      <div className="relative flex min-h-0 flex-1 items-center justify-center bg-muted/20">
        {control && controlling && controlling === controlId && current && (
          <DesktopInputSurface
            image={image}
            controlId={controlling}
            screenId={current.id}
            send={control}
            release={release}
          />
        )}
        {frame && current ? (
          <img
            ref={image}
            alt={current.label || gt`Desktop`}
            draggable={false}
            className="size-full object-contain"
            src={`data:image/jpeg;base64,${frame.jpeg}`}
          />
        ) : (
          <div className="flex max-w-xs flex-col items-center gap-3 p-5 text-center text-sm text-muted-foreground">
            {loading ? <Spinner size="lg" /> : <Monitor className="size-8 opacity-60" />}
            <p role="status">
              {status === "empty"
                ? gt`No agent desktops are running.`
                : status === "unavailable"
                  ? gt`Can’t reach agent-screens. Check that the adapter is running on this machine.`
                  : status === "launchFailed"
                    ? gt`Couldn’t start the desktop. Check the Linux desktop packages or the agent-screens service on this machine.`
                    : status === "stopFailed"
                      ? gt`Couldn’t stop this desktop.`
                      : status === "stopping"
                        ? gt`Stopping desktop…`
                        : status === "opening"
                          ? gt`Opening desktop…`
                          : gt`Connecting…`}
            </p>
            {!loading && (
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  restart(status === "stopFailed" ? {} : { launchIfEmpty: true }, "opening")
                }
              >
                {status === "empty" ? <Play /> : <RefreshCw />}
                {status === "empty" ? gt`Start desktop` : gt`Retry`}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StopDesktop({ onStop }: { onStop: () => void }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        title={gt`Stop desktop`}
        aria-label={gt`Stop desktop`}
        variant="ghost"
        size="icon-sm"
        onClick={() => setOpen(true)}
      >
        <Power />
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Stop this desktop?`}</AlertDialogTitle>
            <AlertDialogDescription>{gt`All applications on this desktop will close. Unsaved changes will be lost.`}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button variant="destructive" onClick={onStop}>{gt`Stop desktop`}</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
