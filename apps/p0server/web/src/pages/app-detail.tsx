import { ArrowLeft, Eye, EyeOff, ExternalLink, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { api, APPS, type AppDetail, type AppStatus, type Logs, usePoll } from "../api";
import { ago, bytes, percent } from "../format";
import {
  Button,
  Card,
  Empty,
  ErrorNote,
  inputClass,
  LogView,
  PageHeader,
  Status,
  stateTone,
  useAction,
  useFeedback,
} from "../ui";

export function AppDetailPage({ name }: { name: string }) {
  const path = `${APPS}/${encodeURIComponent(name)}`;
  const status = usePoll<AppStatus>(path);
  const logs = usePoll<Logs>(`${path}/logs?lines=300`, 4000);
  const detail = usePoll<AppDetail>(`/api/portal/apps/${encodeURIComponent(name)}`, 0);
  const { busy, run } = useAction();
  const { confirm } = useFeedback();
  const app = status.data?.app;
  const usage = status.data?.usage;

  const refresh = () => {
    status.reload();
    logs.reload();
    detail.reload();
  };
  const act = (action: string, body: object = {}) =>
    run(
      action,
      async () => {
        await api(`${path}/actions`, { action, ...body });
        if (action === "remove") window.location.hash = "#/apps";
        else refresh();
      },
      "Done.",
    );

  const remove = async () => {
    const ok = await confirm({
      title: `Remove ${name}?`,
      body: "This deletes the container, its anonymous volumes and its address.",
      action: "Remove app",
    });
    if (ok) await act("remove");
  };
  const toggleSignIn = async () => {
    if (!app) return;
    if (app.requireSignIn) {
      const ok = await confirm({
        title: "Make this app public?",
        body: "Anyone with the address will be able to open it.",
        action: "Make public",
      });
      if (!ok) return;
    }
    await act("sign-in", { requireSignIn: !app.requireSignIn });
  };

  return (
    <>
      <a href="#/apps" className="mb-3 inline-flex items-center gap-1 text-muted hover:text-ink">
        <ArrowLeft className="size-3.5" />
        Apps
      </a>
      <PageHeader
        title={name}
        subtitle={
          app ? (
            <span className="flex flex-wrap items-center gap-3">
              <Status tone={stateTone(app.state, app.health)}>
                {app.state}
                {app.health === "none" ? "" : ` · ${app.health}`}
              </Status>
              <a
                href={app.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-accent hover:underline"
              >
                {app.url}
                <ExternalLink className="size-3" />
              </a>
            </span>
          ) : undefined
        }
      >
        {app ? (
          <>
            {app.state === "running" ? (
              <>
                <Button busy={busy === "restart"} onClick={() => act("restart")}>
                  Restart
                </Button>
                <Button busy={busy === "stop"} onClick={() => act("stop")}>
                  Stop
                </Button>
              </>
            ) : (
              <Button busy={busy === "start"} onClick={() => act("start")}>
                Start
              </Button>
            )}
            <Button
              disabled={!app.canRollback}
              busy={busy === "rollback"}
              onClick={() => act("rollback")}
            >
              Roll back
            </Button>
            <Button variant="primary" busy={busy === "redeploy"} onClick={() => act("redeploy")}>
              Redeploy
            </Button>
          </>
        ) : null}
      </PageHeader>
      <ErrorNote message={status.error ?? status.data?.error ?? undefined} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          ["CPU", usage ? percent(usage.cpuPercent) : "–"],
          ["Memory", usage ? bytes(usage.memoryBytes) : "–"],
          [
            "Network in / out",
            usage ? `${bytes(usage.networkRxBytes)} / ${bytes(usage.networkTxBytes)}` : "–",
          ],
          ["Restarts", app ? String(app.restartCount) : "–"],
        ].map(([label, value]) => (
          <Card key={label} className="p-4">
            <div className="text-xs font-medium text-muted">{label}</div>
            <div className="mt-1 truncate text-lg font-semibold">{value}</div>
          </Card>
        ))}
      </div>

      <Card title="Logs" className="mt-3">
        {logs.error ? <Empty>{logs.error}</Empty> : null}
        <LogView lines={logs.data?.lines ?? []} truncated={logs.data?.truncated ?? false} />
      </Card>

      <div className="mt-3 grid items-start gap-3 lg:grid-cols-2">
        {detail.data ? (
          <EnvEditor
            key={JSON.stringify(detail.data.env)}
            name={name}
            env={detail.data.env}
            onSaved={refresh}
          />
        ) : (
          <Card title="Environment variables">
            <Empty>{detail.error ?? "Loading…"}</Empty>
          </Card>
        )}
        <Card title="History">
          {detail.data?.history.length ? (
            <ol className="divide-y divide-line">
              {detail.data.history.map((event) => (
                <li key={`${event.at}${event.action}`} className="flex gap-3 px-4 py-2.5">
                  <span className="w-24 shrink-0 font-medium capitalize">{event.action}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs leading-5">
                    {event.image}
                  </span>
                  <span className="shrink-0 text-muted">{ago(event.at)}</span>
                </li>
              ))}
            </ol>
          ) : (
            <Empty>Changes made from now on appear here.</Empty>
          )}
        </Card>
      </div>

      {app ? (
        <Card title="Access and removal" className="mt-3">
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-muted">
              {app.requireSignIn
                ? "Visitors must sign in before reaching this app."
                : "Anyone with the address can open this app."}
            </p>
            <div className="flex gap-2">
              <Button busy={busy === "sign-in"} onClick={toggleSignIn}>
                {app.requireSignIn ? "Turn off sign-in" : "Require sign-in"}
              </Button>
              <Button variant="danger" busy={busy === "remove"} onClick={remove}>
                Remove app
              </Button>
            </div>
          </div>
        </Card>
      ) : null}
    </>
  );
}

function EnvEditor({
  name,
  env,
  onSaved,
}: {
  name: string;
  env: Record<string, string>;
  onSaved: () => void;
}) {
  const [rows, setRows] = useState(() =>
    Object.entries(env).map(([key, value], id) => ({ id, key, value })),
  );
  const [reveal, setReveal] = useState(false);
  const [changed, setChanged] = useState(false);
  const { busy, run } = useAction();
  const { confirm } = useFeedback();

  const edit = (next: typeof rows) => {
    setRows(next);
    setChanged(true);
  };
  const save = async () => {
    const ok = await confirm({
      title: "Apply environment variables?",
      body: `${name} is recreated from the same image, so it restarts.`,
      action: "Apply and restart",
    });
    if (!ok) return;
    await run(
      "env",
      async () => {
        const next: Record<string, string> = {};
        for (const row of rows) {
          if (!row.key && !row.value) continue;
          if (row.key in next) throw new Error(`${row.key} is listed twice.`);
          next[row.key] = row.value;
        }
        await api(`/api/portal/apps/${encodeURIComponent(name)}/env`, { env: next });
        setChanged(false);
        onSaved();
      },
      "Environment applied.",
    );
  };

  return (
    <Card
      title="Environment variables"
      action={
        <Button variant="ghost" onClick={() => setReveal(!reveal)}>
          {reveal ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          {reveal ? "Hide values" : "Show values"}
        </Button>
      }
    >
      <div className="space-y-2 p-4">
        {rows.map((row) => (
          <div key={row.id} className="flex gap-2">
            <input
              aria-label="Name"
              className={`${inputClass} flex-2 font-mono text-xs`}
              value={row.key}
              placeholder="KEY"
              onChange={(e) =>
                edit(rows.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))
              }
            />
            <input
              aria-label="Value"
              type={reveal ? "text" : "password"}
              autoComplete="off"
              className={`${inputClass} flex-3 font-mono text-xs`}
              value={row.value}
              placeholder="value"
              onChange={(e) =>
                edit(rows.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)))
              }
            />
            <Button
              variant="ghost"
              aria-label={`Delete ${row.key}`}
              onClick={() => edit(rows.filter((r) => r.id !== row.id))}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        ))}
        <div className="flex justify-between gap-2">
          <Button
            variant="ghost"
            onClick={() =>
              edit([
                ...rows,
                { id: Math.max(-1, ...rows.map((r) => r.id)) + 1, key: "", value: "" },
              ])
            }
          >
            <Plus className="size-3.5" />
            Add variable
          </Button>
          <Button variant="primary" disabled={!changed} busy={busy === "env"} onClick={save}>
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}
