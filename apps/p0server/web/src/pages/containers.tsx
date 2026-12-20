import { Boxes, RefreshCw, ScrollText, Search, X } from "lucide-react";
import { useMemo, useState } from "react";

import { api, APPS, type AppList, type Container, type Logs, usePoll } from "../api";
import { bytes, imageLabel, percent } from "../format";
import {
  Badge,
  Button,
  Card,
  cx,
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

type ContainerFilter = "all" | "apps" | "other" | "stopped";

export function ContainersPage() {
  usePageTitle("Containers");
  const { data, error, fetching, reload } = usePoll<Container[]>("/api/portal/containers", 8000);
  const apps = usePoll<AppList>(APPS, 8000);
  const [logsOf, setLogsOf] = useState<Container>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ContainerFilter>("all");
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

  const sorted = useMemo(
    () =>
      data
        ? [...data].sort(
            (a, b) => Number(!!b.app) - Number(!!a.app) || a.name.localeCompare(b.name),
          )
        : undefined,
    [data],
  );

  const counts = useMemo(() => {
    const all = sorted ?? [];
    let appCount = 0;
    let otherCount = 0;
    let stoppedCount = 0;
    let runningCount = 0;
    for (const c of all) {
      if (c.app) appCount += 1;
      else otherCount += 1;
      if (c.state === "running") runningCount += 1;
      else stoppedCount += 1;
    }
    return {
      all: all.length,
      apps: appCount,
      other: otherCount,
      stopped: stoppedCount,
      running: runningCount,
    };
  }, [sorted]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (sorted ?? []).filter((c) => {
      if (filter === "apps" && !c.app) return false;
      if (filter === "other" && c.app) return false;
      if (filter === "stopped" && c.state === "running") return false;
      if (needle) {
        const hay = `${c.name} ${c.app} ${c.image} ${c.status} ${c.ports}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [sorted, filter, query]);

  return (
    <>
      <PageHeader
        title="Containers"
        subtitle={
          sorted
            ? `${counts.running} running · ${counts.stopped} stopped. Ones that belong to an app are controlled from its page.`
            : "Everything Docker runs on this server. Ones that belong to an app are controlled from its page."
        }
      >
        <Button onClick={reload} disabled={fetching}>
          <RefreshCw className={cx("size-3.5", fetching && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>
      <ErrorNote message={error} onRetry={reload} />
      <Card>
        {sorted?.length ? (
          <>
            {sorted.length >= 2 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <div className="relative min-w-48 flex-1 sm:max-w-xs">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
                  <input
                    type="search"
                    aria-label="Filter containers"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search containers, images, ports…"
                    className="h-8 w-full rounded-lg border border-line bg-page pr-7 pl-8 text-[13px] text-ink placeholder:text-muted/70"
                  />
                  {query ? (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setQuery("")}
                      className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : null}
                </div>
                <div
                  className="flex flex-wrap items-center gap-1"
                  role="group"
                  aria-label="Filter containers"
                >
                  {(
                    [
                      ["all", `All (${counts.all})`],
                      ...(counts.apps > 0 ? ([["apps", `Apps (${counts.apps})`]] as const) : []),
                      ...(counts.other > 0
                        ? ([["other", `Other (${counts.other})`]] as const)
                        : []),
                      ...(counts.stopped > 0
                        ? ([["stopped", `Stopped (${counts.stopped})`]] as const)
                        : []),
                    ] as const
                  ).map(([value, label]) => (
                    <Button
                      key={value}
                      small
                      variant={filter === value ? "primary" : "ghost"}
                      aria-pressed={filter === value}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            {visible.length ? (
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
                {visible.map((c) => (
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
                        <a
                          href={`#/apps/${encodeURIComponent(c.app)}`}
                          className="inline-flex h-8 shrink-0 items-center rounded-lg px-3 text-[13px] font-medium text-muted hover:bg-raised hover:text-ink"
                        >
                          Open app
                        </a>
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
            ) : (
              <Empty
                title="No matching containers"
                action={
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    Clear filters
                  </Button>
                }
              >
                No containers match your current search or filter.
              </Empty>
            )}
          </>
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
  const [lineLimit, setLineLimit] = useState(500);
  const [paused, setPaused] = useState(false);
  const { data, error, fetching, reload } = usePoll<Logs>(
    `${path(container.id)}/logs?lines=${lineLimit}`,
    3000,
    undefined,
    paused,
  );
  return (
    <Modal title={container.name} onClose={onClose} wide>
      <LogView
        title="Logs"
        lines={data?.lines}
        truncated={data?.truncated ?? false}
        error={error}
        height="h-[28rem] max-h-[60vh]"
        downloadName={`${container.name}.log`}
        paused={paused}
        onTogglePause={() => setPaused((value) => !value)}
        onRefresh={reload}
        refreshing={fetching}
        lineLimit={lineLimit}
        onLineLimitChange={setLineLimit}
      />
    </Modal>
  );
}
