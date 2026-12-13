import { Boxes, ScrollText } from "lucide-react";
import { useState } from "react";

import { api, APPS, type AppList, type Container, type Logs, usePoll } from "../api";
import { bytes, imageLabel, percent } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorNote,
  Loading,
  LogView,
  Modal,
  PageHeader,
  Status,
  stateTone,
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const path = (id: string) => `/api/portal/containers/${id}`;
const PAST: Record<string, string> = { start: "Started", stop: "Stopped", restart: "Restarted" };

export function ContainersPage() {
  usePageTitle("Containers");
  const { data, error, reload } = usePoll<Container[]>("/api/portal/containers", 8000);
  const apps = usePoll<AppList>(APPS, 8000);
  const [logsOf, setLogsOf] = useState<Container>();
  // A replacement carries the app's label while it starts, and a failed deploy can leave it behind.
  const live = apps.data ? new Map(apps.data.apps.map((app) => [app.name, app.containerId])) : null;
  const leftOver = (c: Container) => !!c.app && !!live && live.get(c.app) !== c.id;
  const { busy, run } = useAction();
  const { confirm } = useFeedback();

  const act = async (container: Container, action: "start" | "stop" | "restart") => {
    if (action !== "start") {
      const ok = await confirm({
        title: `${action === "stop" ? "Stop" : "Restart"} ${container.name}?`,
        body: "p0server didn't deploy this container, so it can't tell what depends on it. Anything that does is interrupted.",
        action: action === "stop" ? "Stop" : "Restart",
        danger: action === "stop",
      });
      if (!ok) return;
    }
    await run(
      container.id + action,
      async () => {
        await api(`${path(container.id)}/actions`, { action });
        reload();
      },
      `${PAST[action]} ${container.name}.`,
    );
  };

  const sorted = data
    ? [...data].sort((a, b) => Number(!!b.app) - Number(!!a.app) || a.name.localeCompare(b.name))
    : undefined;

  return (
    <>
      <PageHeader
        title="Containers"
        subtitle="Everything Docker runs on this server. Ones that belong to an app are controlled from its page."
      />
      <ErrorNote message={error} />
      <Card>
        {sorted?.length ? (
          <ul className="divide-y divide-line">
            <li
              aria-hidden="true"
              className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.3fr)_4.5rem_5rem_minmax(12rem,auto)] gap-4 px-4 py-2 text-xs font-medium text-muted lg:grid"
            >
              <span>Name</span>
              <span>Status</span>
              <span>Image</span>
              <span>CPU</span>
              <span>Memory</span>
            </li>
            {sorted.map((c) => (
              <li
                key={c.id}
                className="grid gap-x-4 gap-y-1.5 px-4 py-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.3fr)_4.5rem_5rem_minmax(12rem,auto)] lg:items-center"
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium">{c.name}</span>
                    {c.app ? <Badge>app: {c.app}</Badge> : null}
                  </div>
                  {leftOver(c) ? (
                    <p className="mt-0.5 text-xs text-warn">
                      Not live: a new version starting up, or one a failed deploy left behind.
                    </p>
                  ) : null}
                </div>
                <div className="min-w-0 truncate">
                  <Status tone={stateTone(c.state)}>{c.status}</Status>
                </div>
                <div className="min-w-0 font-mono text-xs">
                  <div className="truncate">{imageLabel(c.image).text}</div>
                  {c.ports ? <div className="truncate text-muted">{c.ports}</div> : null}
                </div>
                <div className="flex gap-4 text-muted tabular-nums lg:contents lg:text-ink">
                  <div>
                    <span className="lg:sr-only">CPU </span>
                    {c.cpuPercent === null ? "–" : percent(c.cpuPercent)}
                  </div>
                  <div>
                    <span className="lg:sr-only">Memory </span>
                    {c.memoryBytes === null ? "–" : bytes(c.memoryBytes)}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1 max-lg:-ml-3 lg:justify-end">
                  <Button variant="ghost" onClick={() => setLogsOf(c)}>
                    <ScrollText className="size-3.5" />
                    Logs
                  </Button>
                  {c.app ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        window.location.hash = `#/apps/${c.app}`;
                      }}
                    >
                      Open app
                    </Button>
                  ) : c.state === "running" ? (
                    <>
                      <Button
                        variant="ghost"
                        busy={busy === `${c.id}restart`}
                        onClick={() => act(c, "restart")}
                      >
                        Restart
                      </Button>
                      <Button
                        variant="ghost"
                        busy={busy === `${c.id}stop`}
                        onClick={() => act(c, "stop")}
                      >
                        Stop
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="ghost"
                      busy={busy === `${c.id}start`}
                      onClick={() => act(c, "start")}
                    >
                      Start
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : data ? (
          <Empty icon={Boxes} title="No containers">
            Docker isn't running anything on this server yet.
          </Empty>
        ) : (
          <Loading />
        )}
      </Card>
      {logsOf ? <LogsDialog container={logsOf} onClose={() => setLogsOf(undefined)} /> : null}
    </>
  );
}

function LogsDialog({ container, onClose }: { container: Container; onClose: () => void }) {
  const { data, error } = usePoll<Logs>(`${path(container.id)}/logs?lines=500`, 3000);
  return (
    <Modal title={container.name} onClose={onClose} wide>
      <LogView
        title="Logs"
        lines={data?.lines}
        truncated={data?.truncated ?? false}
        error={error}
        height="h-[28rem] max-h-[60vh]"
      />
    </Modal>
  );
}
