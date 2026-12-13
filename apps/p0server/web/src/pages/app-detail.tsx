import {
  ArrowLeft,
  Box,
  Eye,
  EyeOff,
  FileUp,
  Lock,
  LockOpen,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Square,
  Trash2,
  Undo2,
} from "lucide-react";
import { type ClipboardEvent, useState } from "react";

import {
  api,
  APPS,
  type AppDetail,
  type AppStatus,
  type AppView,
  type Build,
  type Logs,
  type Session,
  usePoll,
  useBuilds,
} from "../api";
import { BuildList, headline } from "../builds";
import { bytes, envKeyProblem, imageLabel, parseEnv, percent, splitLogLine } from "../format";
import {
  Address,
  Ago,
  appState,
  Badge,
  Button,
  Card,
  CopyField,
  cx,
  Empty,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  LogView,
  Modal,
  Note,
  Status,
  STOP_SIGNALS,
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const TABS = [
  { id: "", label: "Logs" },
  { id: "deployments", label: "Deployments" },
  { id: "environment", label: "Environment" },
  { id: "settings", label: "Settings" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const HISTORY_LABELS: Record<string, string> = {
  deploy: "Deployed",
  redeploy: "Redeployed",
  rollback: "Rolled back",
  environment: "Changed environment variables",
  start: "Started",
  stop: "Stopped",
  restart: "Restarted",
};

const DONE: Record<string, string> = {
  start: "Started",
  stop: "Stopped",
  restart: "Restarted",
  redeploy: "Redeployed",
  rollback: "Rolled back",
};

export function AppDetailPage({
  name,
  tab: rawTab,
  session,
}: {
  name: string;
  tab: string | undefined;
  session: Session;
}) {
  usePageTitle(name);
  const tab: Tab = TABS.find((t) => t.id === rawTab)?.id ?? "";
  const path = `${APPS}/${encodeURIComponent(name)}`;
  const status = usePoll<AppStatus>(path);
  // Other tabs only need the last lines, for the crash summary.
  const logs = usePoll<Logs>(
    `${path}/logs?lines=${tab === "" ? 500 : 20}`,
    tab === "" ? 3000 : 15000,
  );
  const detail = usePoll<AppDetail>(`/api/portal/apps/${encodeURIComponent(name)}`, 0);
  const { builds, reload: reloadBuilds } = useBuilds(name);
  const { busy, run } = useAction();
  const { confirm } = useFeedback();
  const app = status.data?.app;

  const refresh = () => {
    status.reload();
    logs.reload();
    detail.reload();
    reloadBuilds();
  };
  const act = (action: string, body: object = {}) =>
    run(
      action,
      async () => {
        await api(`${path}/actions`, { action, ...body });
        if (action === "remove") window.location.hash = "#/apps";
        else refresh();
      },
      action === "remove"
        ? `Removed ${name}.`
        : DONE[action]
          ? `${DONE[action]} ${name}.`
          : undefined,
    );

  const stop = async () => {
    const ok = await confirm({
      title: `Stop ${name}?`,
      body: `${app?.url || "Its address"} answers “App unavailable” until you start it again.`,
      action: "Stop app",
      danger: true,
    });
    if (ok) await act("stop");
  };
  const redeploy = async () => {
    if (!app) return;
    const built = imageLabel(app.image).built;
    const ok = await confirm({
      title: `Redeploy ${name}?`,
      body: built
        ? "The container is recreated from the same build, with the current environment variables. Deploy from p0code to ship new code."
        : `Pulls ${app.image} again and recreates the container with it. Visitors may see a short outage.`,
      action: "Redeploy",
    });
    if (ok) await act("redeploy");
  };
  const rollback = async () => {
    const ok = await confirm({
      title: `Roll back ${name}?`,
      body: "Goes back to the deployment before this one: its image and its environment variables. You can roll forward again the same way.",
      action: "Roll back",
    });
    if (ok) await act("rollback");
  };

  if (status.status === 404) {
    return (
      <>
        <BackLink />
        <Card>
          <Empty
            icon={Box}
            title={`There is no app named ${name}`}
            action={
              <a href="#/apps" className="text-accent hover:underline">
                See all apps
              </a>
            }
          >
            It may have been removed.
          </Empty>
        </Card>
      </>
    );
  }

  const state = app ? appState(app, status.data?.exitCode) : undefined;
  const running = app?.state === "running";

  return (
    <>
      <BackLink />
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{name}</h1>
          {app && state ? (
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
              <Status tone={state.tone}>{state.label}</Status>
              <Address url={app.url} />
              {app.requireSignIn ? (
                <Badge>
                  <Lock className="size-3" />
                  Sign-in required
                </Badge>
              ) : null}
            </div>
          ) : status.error ? null : (
            <p className="mt-1 text-muted">Checking the container…</p>
          )}
        </div>
        {app ? (
          <div className="flex flex-wrap items-center gap-2">
            {running || app.state === "restarting" ? (
              <>
                <Button busy={busy === "restart"} onClick={() => act("restart")}>
                  {busy === "restart" ? null : <RotateCw className="size-3.5" />}
                  Restart
                </Button>
                <Button busy={busy === "stop"} onClick={stop}>
                  {busy === "stop" ? null : <Square className="size-3.5" />}
                  Stop
                </Button>
              </>
            ) : app.state !== "dead" ? (
              <Button busy={busy === "start"} onClick={() => act("start")}>
                {busy === "start" ? null : <Play className="size-3.5" />}
                Start
              </Button>
            ) : null}
            <Button variant="primary" busy={busy === "redeploy"} onClick={redeploy}>
              {busy === "redeploy" ? null : <RotateCcw className="size-3.5" />}
              Redeploy
            </Button>
          </div>
        ) : null}
      </div>
      <ErrorNote message={status.error} />
      {app && status.data ? (
        <Trouble
          app={app}
          status={status.data}
          logs={logs.data?.lines}
          onShowLogs={tab !== ""}
          name={name}
        />
      ) : null}

      {app && failedDeploy(builds, app) ? (
        <Note
          tone="warn"
          title="The last deploy failed"
          action={
            tab === "deployments" ? undefined : (
              <a
                href={`#/apps/${name}/deployments`}
                className="font-medium text-accent hover:underline"
              >
                See why
              </a>
            )
          }
        >
          {failedHeadline(failedDeploy(builds, app)) ?? "The build or its first start failed."}{" "}
          {app.state === "running" ? "The previous version is still live." : null}
        </Note>
      ) : null}

      <Stats status={status.data} />

      <nav
        aria-label="App sections"
        className="mt-5 mb-4 flex gap-1 overflow-x-auto border-b border-line"
      >
        {TABS.map((t) => (
          <a
            key={t.id}
            href={`#/apps/${name}${t.id ? `/${t.id}` : ""}`}
            aria-current={tab === t.id ? "page" : undefined}
            className={cx(
              "-mb-px border-b-2 px-3 py-2 font-medium whitespace-nowrap",
              tab === t.id
                ? "border-accent text-ink"
                : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.id === "deployments" &&
            builds?.some((b) => b.state !== "ready" && b.state !== "failed") ? (
              <span className="ml-1.5 inline-block size-1.5 rounded-full bg-warn align-middle" />
            ) : null}
          </a>
        ))}
      </nav>

      {tab === "" ? (
        <LogView
          title="Logs"
          lines={logs.data?.lines}
          truncated={logs.data?.truncated ?? false}
          error={logs.error}
          empty={
            running
              ? "The app hasn't printed anything yet."
              : "No output. Start the app to see its logs."
          }
        />
      ) : tab === "deployments" ? (
        <Deployments
          app={app}
          detail={detail.data}
          detailError={detail.error}
          builds={builds}
          busy={busy}
          onRedeploy={redeploy}
          onRollback={rollback}
        />
      ) : tab === "environment" ? (
        detail.data ? (
          <EnvEditor
            key={JSON.stringify(detail.data.env)}
            name={name}
            env={detail.data.env}
            onSaved={refresh}
          />
        ) : detail.error ? (
          <ErrorNote message={detail.error} />
        ) : (
          <Card>
            <Loading />
          </Card>
        )
      ) : app ? (
        <AppSettings app={app} name={name} session={session} busy={busy} act={act} />
      ) : (
        <Card>
          <Loading />
        </Card>
      )}
    </>
  );
}

/** The newest build of this app, when it failed after the deploy that is live now. */
function failedDeploy(builds: Build[] | undefined, app: AppView): Build | undefined {
  const latest = builds?.[0];
  return latest?.state === "failed" && Date.parse(latest.at) > Date.parse(app.deployedAt)
    ? latest
    : undefined;
}

const failedHeadline = (build: Build | undefined) =>
  build?.error ? headline(build.error) : undefined;

function BackLink() {
  return (
    <a href="#/apps" className="mb-3 inline-flex items-center gap-1 text-muted hover:text-ink">
      <ArrowLeft className="size-3.5" />
      Apps
    </a>
  );
}

/** Says plainly when an app is down, with the last thing it printed. */
function Trouble({
  app,
  status,
  logs,
  onShowLogs,
  name,
}: {
  app: AppView;
  status: AppStatus;
  logs: string[] | undefined;
  onShowLogs: boolean;
  name: string;
}) {
  const crashing = app.state === "restarting";
  const crashed = app.state === "exited" && !!status.exitCode && !STOP_SIGNALS.has(status.exitCode);
  const unhealthy = app.state === "running" && app.health === "unhealthy";
  const missing = app.state === "dead";
  const dockerError = !!status.error;
  if (!crashing && !crashed && !unhealthy && !missing && !dockerError) return null;

  const tail = (logs ?? [])
    .map((line) => splitLogLine(line).text)
    .filter((line) => line.trim())
    .slice(-4);
  const check = status.healthChecks?.[0];
  const title = missing
    ? `${name}'s container is gone`
    : crashing
      ? `${name} keeps crashing`
      : crashed
        ? `${name} stopped with exit code ${status.exitCode}`
        : unhealthy
          ? `${name} is failing its health check`
          : `Docker couldn't run ${name}`;
  const hint = missing
    ? "Docker no longer has it. Redeploy to create it again."
    : unhealthy
      ? "Docker's health check reports a problem."
      : `It ${crashing ? `has restarted ${app.restartCount} times` : "exited"}. Usually a missing environment variable or a startup error; its last lines:`;

  return (
    <Note
      title={title}
      action={
        onShowLogs && !missing ? (
          <a href={`#/apps/${name}`} className="font-medium text-accent hover:underline">
            Open logs
          </a>
        ) : undefined
      }
    >
      <p>{status.error ?? hint}</p>
      {unhealthy && check?.output ? (
        <pre className="mt-2 max-h-28 overflow-auto rounded-lg bg-[#0b0c0e] px-3 py-2 font-mono text-xs whitespace-pre-wrap text-[#d5d8de]">
          {check.output.trim()}
        </pre>
      ) : !missing && !unhealthy && tail.length ? (
        <pre className="mt-2 max-h-28 overflow-auto rounded-lg bg-[#0b0c0e] px-3 py-2 font-mono text-xs whitespace-pre-wrap text-[#d5d8de]">
          {tail.join("\n")}
        </pre>
      ) : null}
    </Note>
  );
}

function Stats({ status }: { status: AppStatus | undefined }) {
  const usage = status?.usage;
  const app = status?.app;
  const off = app && app.state !== "running";
  const tiles: [string, string, string | undefined][] = [
    ["CPU", usage ? percent(usage.cpuPercent) : "–", undefined],
    [
      "Memory",
      usage ? bytes(usage.memoryBytes) : "–",
      usage?.memoryLimitBytes ? `of ${bytes(usage.memoryLimitBytes)}` : undefined,
    ],
    [
      "Network",
      usage ? `${bytes(usage.networkRxBytes)} in` : "–",
      usage ? `${bytes(usage.networkTxBytes)} out` : undefined,
    ],
    ["Restarts", app ? String(app.restartCount) : "–", app ? "since last deploy" : undefined],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tiles.map(([label, value, detail]) => (
        <Card key={label} className="px-4 py-3">
          <div className="text-xs font-medium text-muted">{label}</div>
          <div className="mt-0.5 truncate text-lg font-semibold tabular-nums">{value}</div>
          <div className="truncate text-xs text-muted">
            {off && label !== "Restarts" ? "Not running" : (detail ?? " ")}
          </div>
        </Card>
      ))}
    </div>
  );
}

function Deployments({
  app,
  detail,
  detailError,
  builds,
  busy,
  onRedeploy,
  onRollback,
}: {
  app: AppView | undefined;
  detail: AppDetail | undefined;
  detailError: string | undefined;
  builds: ReturnType<typeof useBuilds>["builds"];
  busy: string | undefined;
  onRedeploy: () => void;
  onRollback: () => void;
}) {
  const image = app ? imageLabel(app.image) : undefined;
  return (
    <div className="space-y-4">
      {app && image ? (
        <Card title="Running now">
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="min-w-0">
              <p className={cx("truncate font-medium", !image.built && "font-mono text-[13px]")}>
                {image.built ? "Uploaded project" : image.text}
              </p>
              <p className="text-muted">
                {image.built ? `${image.text} · ` : null}
                deployed <Ago at={app.deployedAt} />
                {app.port ? ` · container port ${app.port}` : null}
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                disabled={!app.canRollback}

                busy={busy === "rollback"}
                onClick={onRollback}
              >
                {busy === "rollback" ? null : <Undo2 className="size-3.5" />}
                Roll back
              </Button>
              <Button busy={busy === "redeploy"} onClick={onRedeploy}>
                {busy === "redeploy" ? null : <RotateCcw className="size-3.5" />}
                Redeploy
              </Button>
            </div>
          </div>
        </Card>
      ) : null}
      {builds?.length ? (
        <Card title="Builds">
          <BuildList builds={builds} />
        </Card>
      ) : null}
      <Card title="History">
        {detail?.history.length ? (
          <ol className="divide-y divide-line">
            {detail.history.map((event, index) => {
              const label = imageLabel(event.image);
              return (
                <li
                  key={`${event.at}${event.action}`}
                  className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
                >
                  <span className="font-medium">
                    {HISTORY_LABELS[event.action] ??
                      event.action.charAt(0).toUpperCase() + event.action.slice(1)}
                  </span>
                  <Ago at={event.at} className="text-right text-muted sm:order-last" />
                  <span
                    className={cx(
                      "col-span-2 min-w-0 truncate text-muted sm:col-span-1",
                      !label.built && "font-mono text-xs",
                    )}
                  >
                    {label.text}
                  </span>
                  <span className="hidden sm:block">
                    {index === 0 ? <Badge>Latest</Badge> : null}
                  </span>
                </li>
              );
            })}
          </ol>
        ) : detailError ? (
          <ErrorNote message={detailError} />
        ) : detail ? (
          <Empty>Deploys, rollbacks and restarts show up here.</Empty>
        ) : (
          <Loading />
        )}
      </Card>
    </div>
  );
}

interface Row {
  id: number;
  key: string;
  value: string;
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
  const initial = Object.entries(env).map(([key, value], id) => ({ id, key, value }));
  const [rows, setRows] = useState<Row[]>(initial);
  const [reveal, setReveal] = useState(false);
  const [importing, setImporting] = useState(false);
  const { busy, run } = useAction();
  const { confirm } = useFeedback();
  const fresh = (vars: Record<string, string>, base = Math.max(-1, ...rows.map((r) => r.id)) + 1) =>
    Object.entries(vars).map(([key, value], index) => ({ id: base + index, key, value }));

  const filled = rows.filter((row) => row.key || row.value);
  const counts = new Map<string, number>();
  for (const row of filled) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  const problem = (row: Row) =>
    !row.key && !row.value
      ? undefined
      : (envKeyProblem(row.key) ?? ((counts.get(row.key) ?? 0) > 1 ? "Listed twice." : undefined));
  const invalid = filled.some((row) => problem(row));
  const next = Object.fromEntries(filled.map((row) => [row.key, row.value]));
  const sorted = (vars: Record<string, string>) => JSON.stringify(Object.entries(vars).sort());
  const changed = sorted(next) !== sorted(env);

  const merge = (vars: Record<string, string>) => {
    const kept = rows.filter((row) => (row.key || row.value) && !Object.hasOwn(vars, row.key));
    setRows([...kept, ...fresh(vars)]);
  };
  const update = (id: number, patch: Partial<Row>) =>
    setRows(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  // Pasting KEY=value lines into a name field adds them all.
  const pasteLines = (event: ClipboardEvent<HTMLInputElement>, id: number) => {
    const text = event.clipboardData.getData("text");
    if (!text.includes("=")) return;
    try {
      const vars = parseEnv(text);
      if (!Object.keys(vars).length) return;
      event.preventDefault();
      const rest = rows.filter((row) => row.id !== id || row.value);
      setRows([...rest.filter((row) => !Object.hasOwn(vars, row.key)), ...fresh(vars)]);
    } catch {
      // Not an env file; let the paste happen as typed text.
    }
  };

  const save = async () => {
    const ok = await confirm({
      title: "Apply environment variables?",
      body: `${name} is recreated from the same image with these variables, so it restarts.`,
      action: "Apply and restart",
    });
    if (!ok) return;
    await run(
      "env",
      async () => {
        await api(`/api/portal/apps/${encodeURIComponent(name)}/env`, { env: next });
        onSaved();
      },
      `Applied. ${name} restarted with the new variables.`,
    );
  };

  return (
    <Card
      title="Environment variables"
      action={
        <div className="flex gap-1">
          <Button variant="ghost" onClick={() => setImporting(true)}>
            <FileUp className="size-3.5" />
            Import .env
          </Button>
          <Button variant="ghost" onClick={() => setReveal(!reveal)} aria-pressed={reveal}>
            {reveal ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {reveal ? "Hide values" : "Show values"}
          </Button>
        </div>
      }
    >
      <div className="p-4">
        <p className="mb-3 text-muted">
          Set at runtime, such as <code className="font-mono text-xs">DATABASE_URL</code>. Deploys
          from p0code keep them, unless the deploy brings its own set.
        </p>
        {rows.length ? (
          <div className="space-y-2">
            <div className="hidden gap-2 text-xs font-medium text-muted sm:flex">
              <span className="flex-2">Name</span>
              <span className="flex-3">Value</span>
              <span className="w-8" />
            </div>
            {rows.map((row) => {
              const error = problem(row);
              return (
                <div key={row.id}>
                  <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                    <input
                      aria-label="Name"
                      aria-invalid={error ? true : undefined}
                      className={`${inputClass} font-mono text-xs max-sm:basis-full sm:flex-2`}
                      value={row.key}
                      placeholder="NAME"
                      autoComplete="off"
                      spellCheck={false}
                      onPaste={(event) => pasteLines(event, row.id)}
                      onChange={(e) => update(row.id, { key: e.target.value.trim() })}
                    />
                    <input
                      aria-label={`Value of ${row.key || "new variable"}`}
                      type={reveal ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      className={`${inputClass} min-w-0 flex-1 font-mono text-xs sm:flex-3`}
                      value={row.value}
                      placeholder="value"
                      onChange={(e) => update(row.id, { value: e.target.value })}
                    />
                    <Button
                      variant="ghost"
                      square
                      aria-label={`Delete ${row.key || "variable"}`}
                      onClick={() => setRows(rows.filter((r) => r.id !== row.id))}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                  {error ? <p className="mt-1 text-xs text-bad">{error}</p> : null}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-muted">
            No variables yet. Add one, or import an .env file.
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" onClick={() => setRows([...rows, ...fresh({ "": "" })])}>
            <Plus className="size-3.5" />
            Add variable
          </Button>
          <div className="flex items-center gap-2">
            {changed ? <span className="text-xs text-muted">Unsaved changes</span> : null}
            {changed ? <Button onClick={() => setRows(initial)}>Discard</Button> : null}
            <Button
              variant="primary"
              disabled={!changed || invalid}
              busy={busy === "env"}
              onClick={save}
            >
              Save and restart
            </Button>
          </div>
        </div>
      </div>
      {importing ? (
        <ImportDialog
          onClose={() => setImporting(false)}
          onImport={(vars) => {
            merge(vars);
            setImporting(false);
          }}
        />
      ) : null}
    </Card>
  );
}

function ImportDialog({
  onClose,
  onImport,
}: {
  onClose: () => void;
  onImport: (vars: Record<string, string>) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  return (
    <Modal title="Import an .env file" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          try {
            onImport(parseEnv(text));
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
          }
        }}
      >
        <Field
          label="Variables"
          hint="Paste KEY=value lines. Ones with the same name replace what's there. Nothing applies until you save."
          error={error}
        >
          <textarea
            data-autofocus
            rows={8}
            spellCheck={false}
            className={`${inputClass} font-mono text-xs`}
            value={text}
            aria-invalid={error ? true : undefined}
            onChange={(event) => {
              setText(event.target.value);
              setError(undefined);
            }}
            placeholder={"DATABASE_URL=postgres://…\nNODE_ENV=production"}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!text.trim()}>
            Add variables
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AppSettings({
  app,
  name,
  session,
  busy,
  act,
}: {
  app: AppView;
  name: string;
  session: Session;
  busy: string | undefined;
  act: (action: string, body?: object) => Promise<boolean>;
}) {
  const { confirm } = useFeedback();
  const toggleSignIn = async () => {
    if (app.requireSignIn) {
      const ok = await confirm({
        title: `Make ${name} public?`,
        body: "Anyone with the address will be able to open it, without signing in.",
        action: "Make public",
        danger: true,
      });
      if (!ok) return;
    }
    await act("sign-in", { requireSignIn: !app.requireSignIn });
  };
  const remove = async () => {
    const ok = await confirm({
      title: `Remove ${name}?`,
      body: (
        <>
          <p>
            This deletes the container, its files and anonymous volumes, and frees{" "}
            {app.url ? (
              <b className="font-medium text-ink">{app.url.replace(/^https?:\/\//, "")}</b>
            ) : (
              "its address"
            )}
            . It can't be undone.
          </p>
        </>
      ),
      action: "Remove app",
      danger: true,
      typeToConfirm: name,
    });
    if (ok) await act("remove");
  };

  return (
    <div className="space-y-4">
      <Card title="Address">
        <div className="space-y-3 p-4">
          <Field label="Public address">
            <CopyField value={app.url || "No base domain set"} label="Copy address" />
          </Field>
          {app.localUrl ? (
            <Field label="On the server" hint="Reachable only from the server itself.">
              <CopyField value={app.localUrl} label="Copy local address" />
            </Field>
          ) : null}
          <Field label="Image">
            <CopyField value={app.image} label="Copy image" />
          </Field>
        </div>
      </Card>
      <Card title="Access">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex min-w-0 items-start gap-3">
            {app.requireSignIn ? (
              <Lock className="mt-0.5 size-4 shrink-0 text-good" />
            ) : (
              <LockOpen className="mt-0.5 size-4 shrink-0 text-muted" />
            )}
            <div>
              <p className="font-medium">
                {app.requireSignIn ? "Visitors must sign in" : "Public"}
              </p>
              <p className="text-muted">
                {app.requireSignIn
                  ? "Only the app visitors listed in Settings can open it."
                  : session.signInReady
                    ? "Anyone with the address can open it."
                    : "Anyone with the address can open it. Set up a sign-in provider in Settings to restrict it."}
              </p>
            </div>
          </div>
          <Button
            busy={busy === "sign-in"}
            disabled={!app.requireSignIn && !session.signInReady}
            onClick={toggleSignIn}
          >
            {app.requireSignIn ? "Make public" : "Require sign-in"}
          </Button>
        </div>
      </Card>
      <Card title="Danger zone" className="border-bad/30">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="font-medium">Remove this app</p>
            <p className="text-muted">
              Deletes the container, its address and the images built for it.
            </p>
          </div>
          <Button variant="danger" busy={busy === "remove"} onClick={remove}>
            {busy === "remove" ? null : <Trash2 className="size-3.5" />}
            Remove app
          </Button>
        </div>
      </Card>
    </div>
  );
}
