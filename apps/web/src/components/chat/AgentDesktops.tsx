import { useAtomValue } from "@effect/atom-react";
import {
  type AgentScreenInput,
  type AgentScreenResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Monitor, Pause, Play, RefreshCw } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";

type ReadScreen = (input: AgentScreenInput, signal: AbortSignal) => Promise<AgentScreenResult>;
type Screens = Extract<AgentScreenResult, { status: "ready" }>["screens"];

export function AgentDesktops({
  environmentId,
  visible,
}: {
  environmentId: EnvironmentId;
  visible: boolean;
}) {
  const gt = useGT();
  const allowed = useAtomValue(serverEnvironment.readAgentScreen.permissionAtom(environmentId));
  const request = useAtomCommand(serverEnvironment.readAgentScreen, { reportFailure: false });
  const read: ReadScreen = useStableCallback(
    async (input: AgentScreenInput, signal: AbortSignal): Promise<AgentScreenResult> => {
      const result = await request({ environmentId, input }, { signal });
      return result._tag === "Success" ? result.value : { status: "unavailable" };
    },
  );
  if (!allowed)
    return (
      <p className="p-4 text-sm text-muted-foreground">{gt`Viewing desktops requires full access to this machine.`}</p>
    );
  return <DesktopViewer read={read} visible={visible} />;
}

function subscribeVisibility(update: () => void) {
  document.addEventListener("visibilitychange", update);
  return () => document.removeEventListener("visibilitychange", update);
}

export function DesktopViewer({ read, visible }: { read: ReadScreen; visible: boolean }) {
  const gt = useGT();
  const foreground = useSyncExternalStore(subscribeVisibility, () => !document.hidden);
  const [screens, setScreens] = useState<Screens>([]);
  const [selection, setSelection] = useState<AgentScreenInput>({});
  const [frame, setFrame] = useState<string>();
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState<"loading" | "empty" | "unavailable" | "live">("loading");
  const active = visible && foreground && !paused;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns a cancellable, single-flight polling loop for the visible desktop
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let refreshAt = 0;
    const { screenId: selected } = selection;
    let current = selected;
    const poll = async () => {
      if (signal.aborted) return;
      if (Date.now() >= refreshAt || current === undefined) {
        const list = await read({}, signal);
        if (signal.aborted) return;
        const available = list.status === "ready" ? list.screens : [];
        setScreens(available);
        const next = available.find((s) => s.id === selected) ?? available[0];
        if (next?.id !== current) setFrame(undefined);
        current = next?.id;
        if (current === undefined) {
          setStatus(list.status === "ready" ? "empty" : "unavailable");
          timer = window.setTimeout(poll, 5000);
          return;
        }
        refreshAt = Date.now() + 5000;
      }
      const result = await read({ screenId: current }, signal);
      if (signal.aborted) return;
      if (result.status === "frame") {
        setFrame(result.jpeg);
        setStatus("live");
        timer = window.setTimeout(poll, 250);
      } else {
        setFrame(undefined);
        setStatus(result.status === "missing" ? "loading" : "unavailable");
        refreshAt = 0;
        timer = window.setTimeout(poll, result.status === "missing" ? 500 : 5000);
      }
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, read, selection]);

  const current = screens.find((s) => s.id === selection.screenId) ?? screens[0];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2 text-xs">
        <Monitor className="size-4 shrink-0 text-muted-foreground" />
        {current ? (
          <select
            aria-label={gt`Desktops`}
            className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2"
            value={current.id}
            onChange={(event) => {
              setSelection({ screenId: event.target.value });
              setPaused(false);
              setStatus("loading");
              setFrame(undefined);
            }}
          >
            {screens.map(({ id, label }) => (
              <option key={id} value={id}>
                {id} · {label || gt`Desktop`}
              </option>
            ))}
          </select>
        ) : (
          <span className="flex-1">{gt`Desktops`}</span>
        )}
        <span className="shrink-0 text-muted-foreground">{gt`View only`}</span>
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
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/20">
        {frame && current ? (
          <img
            alt={current.label || gt`Desktop`}
            draggable={false}
            className="size-full object-contain"
            src={`data:image/jpeg;base64,${frame}`}
          />
        ) : (
          <div className="flex max-w-xs flex-col items-center gap-3 p-5 text-center text-sm text-muted-foreground">
            <Monitor className="size-8 opacity-60" />
            <p role="status">
              {status === "empty"
                ? gt`No agent desktops are running.`
                : status === "unavailable"
                  ? gt`Can’t reach agent-screens. Check that the adapter is running on this machine.`
                  : gt`Connecting…`}
            </p>
            {(status === "empty" || status === "unavailable") && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setStatus("loading");
                  setSelection({ ...selection });
                }}
              >
                <RefreshCw />
                {gt`Retry`}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
