import {
  ArrowLeft,
  Box,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FileUp,
  Lock,
  LockOpen,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Search,
  Square,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { type ClipboardEvent, useRef, useState } from "react";

import {
  api,
  APPS,
  type AppDetail,
  type AppStatus,
  type AppView,
  type Build,
  buildRunning,
  type DomainChecks,
  type Logs,
  type Session,
  useBuilds,
  usePoll,
} from "../api";
import { BuildDialog, BuildList, headline } from "../builds";
import { AppDatabaseCard } from "../databases";
import {
  bytes,
  domainState,
  envKeyProblem,
  envValueProblem,
  formatEnv,
  imageLabel,
  imageProblem,
  parseEnv,
  percent,
  storagePathProblem,
  subdomainProblem,
} from "../format";
import { PortsTab } from "../ports";
import { buildDiagnosticsReport, diagnoseApp } from "../troubleshoot";
import {
  Address,
  Ago,
  appState,
  Badge,
  Button,
  Card,
  CopyButton,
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
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const TABS = [
  { id: "", label: "Logs" },
  { id: "deployments", label: "Deployments" },
  { id: "traffic", label: "Traffic" },
  { id: "ports", label: "Ports" },
  { id: "environment", label: "Environment" },
  { id: "settings", label: "Settings" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const HISTORY_LABELS: Record<string, string> = {
  deploy: "Deployed",
  redeploy: "Redeployed",
  rollback: "Rolled back",
  environment: "Changed environment variables",
  storage: "Changed storage",
  "open-port": "Opened a public port",
  "close-port": "Closed a public port",
  database: "Changed database",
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
  const [logLines, setLogLines] = useState(500);
  const [logsPaused, setLogsPaused] = useState(false);
  const [watchingBuild, setWatchingBuild] = useState<Build>();
  const status = usePoll<AppStatus>(path);
  // Other tabs only need the last lines, for the crash summary.
  const logs = usePoll<Logs>(
    `${path}/logs?lines=${tab === "" ? logLines : 30}`,
    tab === "" ? 3000 : 15000,
    undefined,
    tab === "" && logsPaused,
  );
  const detail = usePoll<AppDetail>(`/api/portal/apps/${encodeURIComponent(name)}`, 0);
  const { builds, reload: reloadBuilds } = useBuilds(name);
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const app = status.data?.app;
  const activeBuild = builds?.find(buildRunning);
  const openBuild =
    watchingBuild && (builds?.find((b) => b.image === watchingBuild.image) ?? watchingBuild);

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
  const failedBuild = app ? failedDeploy(builds, app) : undefined;
  const envCount = detail.data ? Object.keys(detail.data.env).length : undefined;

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
      <ErrorNote message={status.error} onRetry={refresh} />
      {failure ? (
        <ErrorNote message={failure.message} output={failure.output} onDismiss={clearFailure} />
      ) : null}
      {activeBuild ? (
        <Note
          tone="info"
          title={
            activeBuild.state === "queued"
              ? "A new deployment is queued"
              : activeBuild.state === "deploying"
                ? "Starting the new deployment…"
                : "Building a new deployment…"
          }
          action={
            <Button variant="secondary" onClick={() => setWatchingBuild(activeBuild)}>
              Watch live output
            </Button>
          }
        >
          Started <Ago at={activeBuild.at} />.{" "}
          {detail.data?.storage.length
            ? "The app has storage, so it is briefly offline while the new version starts."
            : "Traffic stays on the current container until the new version passes readiness checks."}
        </Note>
      ) : null}
      {app && status.data ? (
        <Trouble
          app={app}
          status={status.data}
          logs={logs.data?.lines}
          latestBuild={builds?.[0]}
          onShowLogs={tab !== ""}
          busy={busy}
          onStart={() => void act("start")}
          onRedeploy={() => void redeploy()}
          onRollback={() => void rollback()}
        />
      ) : null}

      {app && failedBuild ? (
        <Note
          tone="warn"
          title="The last deploy failed"
          action={
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => setWatchingBuild(failedBuild)}>
                View output
              </Button>
              {tab !== "deployments" ? (
                <a
                  href={`#/apps/${encodeURIComponent(name)}/deployments`}
                  className="text-[13px] font-medium text-accent hover:underline"
                >
                  Deployments
                </a>
              ) : null}
            </div>
          }
        >
          {failedHeadline(failedBuild) ?? "The build or its first start failed."}{" "}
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
            href={`#/apps/${encodeURIComponent(name)}${t.id ? `/${t.id}` : ""}`}
            aria-current={tab === t.id ? "page" : undefined}
            className={cx(
              "-mb-px border-b-2 px-3 py-2 font-medium whitespace-nowrap",
              tab === t.id
                ? "border-accent text-ink"
                : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.id === "environment" && envCount !== undefined && envCount > 0 ? (
              <span className="ml-1.5 text-xs text-muted">({envCount})</span>
            ) : null}
            {t.id === "deployments" && activeBuild ? (
              <span className="ml-1.5 inline-block size-1.5 rounded-full bg-warn align-middle" />
            ) : null}
          </a>
        ))}
      </nav>

      {tab === "traffic" ? (
        <Traffic key={name} name={name} />
      ) : tab === "ports" ? (
        <PortsTab name={name} app={app} onChanged={refresh} />
      ) : tab === "" ? (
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
          downloadName={`${name}.log`}
          paused={logsPaused}
          onTogglePause={() => setLogsPaused((value) => !value)}
          onRefresh={() => logs.reload()}
          refreshing={logs.fetching}
          lineLimit={logLines}
          onLineLimitChange={(next) => setLogLines(next)}
        />
      ) : tab === "deployments" ? (
        <Deployments
          app={app}
          detail={detail.data}
          detailError={detail.error}
          onRetryDetail={detail.reload}
          builds={builds}
          busy={busy}
          onRedeploy={redeploy}
          onRollback={rollback}
        />
      ) : tab === "environment" ? (
        detail.data ? (
          <div className="space-y-4">
            <AppDatabaseCard
              key={`database:${detail.data.database}`}
              name={name}
              linked={detail.data.database}
              ownUrl={Object.hasOwn(detail.data.env, "DATABASE_URL")}
              onSaved={refresh}
            />
            <EnvEditor
              key={JSON.stringify(detail.data.env)}
              name={name}
              env={detail.data.env}
              onSaved={refresh}
            />
          </div>
        ) : detail.error ? (
          <ErrorNote message={detail.error} onRetry={detail.reload} />
        ) : (
          <Card>
            <Loading />
          </Card>
        )
      ) : app ? (
        <AppSettings
          key={`${app.subdomain}:${app.port ?? ""}:${app.image}`}
          app={app}
          name={name}
          session={session}
          busy={busy}
          act={act}
          onUpdated={refresh}
          detail={detail.data}
          detailError={detail.error}
          onRetryDetail={detail.reload}
        />
      ) : (
        <Card>
          <Loading />
        </Card>
      )}
      {openBuild ? (
        <BuildDialog build={openBuild} onClose={() => setWatchingBuild(undefined)} />
      ) : null}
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

/** Diagnoses unhealthy, crashing, restarting, stopped or unpublished apps with recovery actions. */
function Trouble({
  app,
  status,
  logs,
  latestBuild,
  onShowLogs,
  busy,
  onStart,
  onRedeploy,
  onRollback,
}: {
  app: AppView;
  status: AppStatus;
  logs: string[] | undefined;
  latestBuild: Build | undefined;
  onShowLogs: boolean;
  busy: string | undefined;
  onStart: () => void;
  onRedeploy: () => void;
  onRollback: () => void;
}) {
  const [showAllChecks, setShowAllChecks] = useState(false);
  const diagnosis = diagnoseApp(app, status, logs);
  if (!diagnosis) return null;

  const checks = status.healthChecks ?? [];
  const visibleChecks = showAllChecks ? checks : checks.slice(0, 1);
  const showDiagnosticsCopy = diagnosis.kind !== "stopped" && diagnosis.kind !== "no-address";
  const showRollback =
    app.canRollback &&
    (diagnosis.kind === "out-of-memory" ||
      diagnosis.kind === "crashing" ||
      diagnosis.kind === "crashed" ||
      diagnosis.kind === "unhealthy" ||
      diagnosis.kind === "restarted");
  const showEnvLink =
    diagnosis.kind === "crashing" || diagnosis.kind === "crashed" || diagnosis.kind === "unhealthy";

  const report = showDiagnosticsCopy ? buildDiagnosticsReport(app, status, latestBuild) : "";

  return (
    <Note tone={diagnosis.tone} title={diagnosis.title}>
      <p>{diagnosis.summary}</p>
      {diagnosis.hints.length ? (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs">
          {diagnosis.hints.map((hint) => (
            <li key={hint}>{hint}</li>
          ))}
        </ul>
      ) : null}
      {diagnosis.kind === "unhealthy" && visibleChecks.length ? (
        <div className="mt-2 space-y-1.5">
          {visibleChecks.map((check) => (
            <div
              key={`${check.at}-${check.exitCode}`}
              className="rounded-lg bg-[#0b0c0e] px-3 py-2"
            >
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8d939e]">
                <span>Health check exited {check.exitCode}</span>
                {check.at ? <Ago at={check.at} /> : null}
              </div>
              <pre className="max-h-28 overflow-auto font-mono text-xs whitespace-pre-wrap text-[#d5d8de]">
                {check.output.trim() || "(no output)"}
              </pre>
            </div>
          ))}
          {checks.length > 1 ? (
            <Button variant="ghost" small onClick={() => setShowAllChecks((value) => !value)}>
              {showAllChecks ? (
                <>
                  <ChevronUp className="size-3" />
                  Hide earlier checks
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" />
                  Show all {checks.length} health checks
                </>
              )}
            </Button>
          ) : null}
        </div>
      ) : diagnosis.logExcerpt.length ? (
        <pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-[#0b0c0e] px-3 py-2 font-mono text-xs whitespace-pre-wrap text-[#d5d8de]">
          {diagnosis.logExcerpt.join("\n")}
        </pre>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {diagnosis.kind === "stopped" ? (
          <Button variant="primary" small busy={busy === "start"} onClick={onStart}>
            {busy === "start" ? null : <Play className="size-3" />}
            Start app
          </Button>
        ) : null}
        {diagnosis.kind === "missing" ? (
          <Button variant="primary" small busy={busy === "redeploy"} onClick={onRedeploy}>
            {busy === "redeploy" ? null : <RotateCcw className="size-3" />}
            Redeploy
          </Button>
        ) : null}
        {showRollback ? (
          <Button variant="secondary" small busy={busy === "rollback"} onClick={onRollback}>
            {busy === "rollback" ? null : <Undo2 className="size-3" />}
            Roll back
          </Button>
        ) : null}
        {onShowLogs && showDiagnosticsCopy && diagnosis.kind !== "missing" ? (
          <a
            href={`#/apps/${encodeURIComponent(app.name)}`}
            className="text-xs font-medium text-accent hover:underline"
          >
            Open logs
          </a>
        ) : null}
        {showEnvLink ? (
          <a
            href={`#/apps/${encodeURIComponent(app.name)}/environment`}
            className="text-xs font-medium text-accent hover:underline"
          >
            Check environment
          </a>
        ) : null}
        {showDiagnosticsCopy ? (
          <CopyButton text={report} label="Copy diagnostics" showLabel small />
        ) : null}
      </div>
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
  onRetryDetail,
  builds,
  busy,
  onRedeploy,
  onRollback,
}: {
  app: AppView | undefined;
  detail: AppDetail | undefined;
  detailError: string | undefined;
  onRetryDetail: () => void;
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
            <div className="flex flex-wrap items-center gap-2">
              <Button disabled={!app.canRollback} busy={busy === "rollback"} onClick={onRollback}>
                {busy === "rollback" ? null : <Undo2 className="size-3.5" />}
                Roll back
              </Button>
              <Button busy={busy === "redeploy"} onClick={onRedeploy}>
                {busy === "redeploy" ? null : <RotateCcw className="size-3.5" />}
                Redeploy
              </Button>
            </div>
          </div>
          {!app.canRollback ? (
            <p className="border-t border-line px-4 py-2 text-xs text-muted">
              Roll back becomes available after a second deployment or environment change.
            </p>
          ) : null}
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
          <div className="p-4">
            <ErrorNote message={detailError} onRetry={onRetryDetail} />
          </div>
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
  const initial = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value], id) => ({ id, key, value }));
  const [rows, setRows] = useState<Row[]>(initial);
  const [reveal, setReveal] = useState(false);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState("");
  const lastAddedId = useRef<number | null>(null);
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const fresh = (vars: Record<string, string>, base = Math.max(-1, ...rows.map((r) => r.id)) + 1) =>
    Object.entries(vars).map(([key, value], index) => ({ id: base + index, key, value }));

  const filled = rows.filter((row) => row.key || row.value);
  const counts = new Map<string, number>();
  for (const row of filled) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  const problem = (row: Row) =>
    !row.key && !row.value
      ? undefined
      : (envKeyProblem(row.key) ??
        envValueProblem(row.value) ??
        ((counts.get(row.key) ?? 0) > 1 ? "Listed twice." : undefined));
  const invalid = filled.some((row) => problem(row));
  const next = Object.fromEntries(filled.map((row) => [row.key, row.value]));
  const sorted = (vars: Record<string, string>) => JSON.stringify(Object.entries(vars).sort());
  const changed = sorted(next) !== sorted(env);

  const needle = query.trim().toLowerCase();
  const visibleRows = needle ? rows.filter((row) => row.key.toLowerCase().includes(needle)) : rows;

  const merge = (vars: Record<string, string>) => {
    const kept = rows.filter((row) => (row.key || row.value) && !Object.hasOwn(vars, row.key));
    setRows([...kept, ...fresh(vars)]);
    clearFailure();
  };
  const update = (id: number, patch: Partial<Row>) => {
    setRows(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    if (failure) clearFailure();
  };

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
      clearFailure();
    } catch {
      // Not an env file; let the paste happen as typed text.
    }
  };

  const addVariable = () => {
    const created = fresh({ "": "" });
    const createdRow = created[0];
    if (createdRow) lastAddedId.current = createdRow.id;
    setQuery("");
    setRows([...rows, ...created]);
  };

  const save = async () => {
    const ok = await confirm({
      title: "Apply environment variables?",
      body: `${name} is recreated from the same image with these variables, so it restarts. If startup fails, p0server goes back to the previous container.`,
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
      { silentErrorToast: true },
    );
  };

  return (
    <Card
      title={`Environment variables${filled.length ? ` (${filled.length})` : ""}`}
      action={
        <div className="flex flex-wrap gap-1">
          <Button variant="ghost" onClick={() => setImporting(true)}>
            <FileUp className="size-3.5" />
            Import .env
          </Button>
          {filled.length ? <CopyButton text={formatEnv(next)} label="Copy .env" showLabel /> : null}
          <Button variant="ghost" onClick={() => setReveal(!reveal)} aria-pressed={reveal}>
            {reveal ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {reveal ? "Hide values" : "Show values"}
          </Button>
        </div>
      }
    >
      <div className="p-4">
        <p className="mb-3 text-muted">
          Set at runtime, such as <code className="font-mono text-xs">NODE_ENV</code>. Deploys from
          p0code keep them, unless the deploy brings its own set.
        </p>
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        {rows.length >= 6 ? (
          <div className="relative mb-3 max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
            <input
              type="search"
              aria-label="Filter variables"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter by variable name…"
              className="h-8 w-full rounded-lg border border-line bg-page pr-7 pl-8 text-xs text-ink placeholder:text-muted/70"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : null}
        {visibleRows.length ? (
          <div className="space-y-2">
            <div className="hidden gap-2 text-xs font-medium text-muted sm:flex">
              <span className="flex-2">Name</span>
              <span className="flex-3">Value</span>
              <span className="w-[4.25rem]" />
            </div>
            {visibleRows.map((row) => {
              const error = problem(row);
              return (
                <div key={row.id}>
                  <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                    <input
                      ref={(node) => {
                        if (node && lastAddedId.current === row.id) {
                          node.focus();
                          lastAddedId.current = null;
                        }
                      }}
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
                    <div className="flex shrink-0 items-center gap-0.5">
                      <CopyButton
                        text={row.value}
                        label={`Copy value of ${row.key || "variable"}`}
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
                  </div>
                  {error ? <p className="mt-1 text-xs text-bad">{error}</p> : null}
                </div>
              );
            })}
          </div>
        ) : rows.length ? (
          <p className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-muted">
            No variables matching “{query}”.
          </p>
        ) : (
          <p className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-muted">
            No variables yet. Add one, paste KEY=value lines, or import an .env file.
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" onClick={addVariable}>
            <Plus className="size-3.5" />
            Add variable
          </Button>
          <div className="flex items-center gap-2">
            {changed ? <span className="text-xs text-muted">Unsaved changes</span> : null}
            {changed ? (
              <Button
                onClick={() => {
                  setRows(initial);
                  clearFailure();
                }}
              >
                Discard
              </Button>
            ) : null}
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
  onUpdated,
  detail,
  detailError,
  onRetryDetail,
}: {
  app: AppView;
  name: string;
  session: Session;
  busy: string | undefined;
  act: (action: string, body?: object) => Promise<boolean>;
  onUpdated: () => void;
  detail: AppDetail | undefined;
  detailError: string | undefined;
  onRetryDetail: () => void;
}) {
  const { confirm } = useFeedback();
  const { busy: saveBusy, failure, clearFailure, run } = useAction();
  const imageInfo = imageLabel(app.image);
  const rawDigestImage = app.image.startsWith("sha256:");
  const canEditImage = !imageInfo.built && !rawDigestImage;

  const [domain, setDomain] = useState("");
  const checks = usePoll<DomainChecks>(
    `${APPS}/${encodeURIComponent(name)}/domains`,
    30000,
    undefined,
    !app.domains?.length,
  );
  const [subdomain, setSubdomain] = useState(app.subdomain);
  const [port, setPort] = useState(app.port ? String(app.port) : "");
  const [image, setImage] = useState(app.image);

  const trimmedSubdomain = subdomain.trim().toLowerCase();
  const trimmedPort = port.trim();
  const trimmedImage = image.trim();
  const parsedPort = trimmedPort ? Number(trimmedPort) : null;

  const subdomainErr = !trimmedSubdomain
    ? "Enter a subdomain."
    : subdomainProblem(trimmedSubdomain);
  const portErr =
    parsedPort === null
      ? app.port
        ? "Enter a port or keep the current value."
        : undefined
      : !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535
        ? "Port must be a whole number between 1 and 65535."
        : undefined;
  const imageErr = canEditImage ? imageProblem(trimmedImage) : undefined;

  const configChanged =
    trimmedSubdomain !== app.subdomain ||
    (parsedPort ?? null) !== (app.port ?? null) ||
    (canEditImage && trimmedImage !== app.image);

  const saveConfig = async () => {
    if (subdomainErr || portErr || imageErr || !configChanged) return;
    const ok = await confirm({
      title: `Update ${name}?`,
      body: "Recreates the container with the updated settings. Current environment variables are kept; traffic switches once the new container is ready.",
      action: "Update and restart",
    });
    if (!ok) return;
    await run(
      "update-config",
      async () => {
        await api(APPS, {
          name,
          source: { _tag: "image", image: canEditImage ? trimmedImage : app.image },
          ...(trimmedSubdomain !== app.subdomain ? { subdomain: trimmedSubdomain } : {}),
          ...(parsedPort !== null && parsedPort !== app.port ? { port: parsedPort } : {}),
        });
        onUpdated();
      },
      `Updated ${name}.`,
      { silentErrorToast: true },
    );
  };

  const removeDomain = async (host: string) => {
    const ok = await confirm({
      title: `Remove ${host}?`,
      body: (
        <>
          <p>The app stays available at its original address. Remove the DNS record separately.</p>
          {app.requireSignIn ? (
            <p className="mt-2">Visitors will be signed out on every address for this app.</p>
          ) : null}
        </>
      ),
      action: "Remove domain",
      danger: true,
    });
    if (ok) await act("remove-domain", { domain: host });
  };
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
            This deletes the container and its files, detaches all custom domains and frees{" "}
            {app.url ? (
              <b className="font-medium text-ink">{app.url.replace(/^https?:\/\//, "")}</b>
            ) : (
              "its address"
            )}
            . It can't be undone.
          </p>
          {detail?.storage.length ? (
            <p>
              The storage volumes stay on the server. An app with the same name and folders gets
              them back.
            </p>
          ) : null}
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
      <Card title="Routing & deployment">
        <form
          className="space-y-4 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void saveConfig();
          }}
        >
          <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Subdomain"
              error={subdomainErr}
              hint={
                session.baseDomain
                  ? `Public address: https://${trimmedSubdomain || app.subdomain}.${session.baseDomain}`
                  : "Set a base domain on the server to publish over HTTPS."
              }
            >
              <input
                className={inputClass}
                value={subdomain}
                aria-invalid={subdomainErr ? true : undefined}
                onChange={(event) => {
                  setSubdomain(event.target.value.toLowerCase());
                  if (failure) clearFailure();
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label="Container port"
              error={portErr}
              hint="Internal HTTP port the app listens on inside the container."
            >
              <input
                type="number"
                min={1}
                max={65535}
                className={inputClass}
                value={port}
                aria-invalid={portErr ? true : undefined}
                onChange={(event) => {
                  setPort(event.target.value);
                  if (failure) clearFailure();
                }}
                placeholder="Auto-detected"
              />
            </Field>
          </div>
          {canEditImage ? (
            <Field
              label="Docker image"
              error={imageErr}
              hint="Change the image or tag (for example, to upgrade or pin a version)."
            >
              <input
                className={`${inputClass} font-mono text-xs`}
                value={image}
                aria-invalid={imageErr ? true : undefined}
                onChange={(event) => {
                  setImage(event.target.value);
                  if (failure) clearFailure();
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          ) : (
            <Field
              label="Image"
              hint={
                imageInfo.built
                  ? "Built from an uploaded project. Deploy from p0code to ship new code."
                  : undefined
              }
            >
              <CopyField value={app.image} label="Copy image" />
            </Field>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
            <span className="text-xs text-muted">
              {configChanged
                ? "Saving recreates the container and updates Caddy routes."
                : "Environment variables are preserved when updating settings."}
            </span>
            <div className="flex items-center gap-2">
              {configChanged ? (
                <Button
                  onClick={() => {
                    setSubdomain(app.subdomain);
                    setPort(app.port ? String(app.port) : "");
                    setImage(app.image);
                    clearFailure();
                  }}
                >
                  Discard
                </Button>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                disabled={
                  !configChanged || Boolean(subdomainErr || portErr || imageErr) || rawDigestImage
                }
                busy={saveBusy === "update-config"}
              >
                {saveBusy === "update-config" ? "Updating…" : "Save and restart"}
              </Button>
            </div>
          </div>
        </form>
      </Card>
      <Card title="Addresses">
        <div className="space-y-3 p-4">
          <Field label="Public address">
            <CopyField value={app.url || "No base domain set"} label="Copy address" />
          </Field>
          {app.localUrl ? (
            <Field label="On the server" hint="Reachable only from the server itself.">
              <CopyField value={app.localUrl} label="Copy local address" />
            </Field>
          ) : null}
        </div>
      </Card>
      <Card title="Custom domains">
        <div className="space-y-3 p-4">
          {app.domains?.length ? (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-muted">
                  Checks DNS and HTTPS for each domain. Updates every 30 seconds.
                </p>
                <Button onClick={checks.reload} disabled={checks.fetching}>
                  {checks.fetching ? "Checking…" : "Check now"}
                </Button>
              </div>
              <ErrorNote message={checks.error} onRetry={checks.reload} />
            </>
          ) : null}
          {app.domains?.map((host) => {
            const check = checks.data?.domains.find((entry) => entry.domain === host);
            const state = domainState(check, checks.fetching);
            return (
              <div key={host} className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <Address url={"https://" + host} />
                  <div>
                    <Status tone={state.tone}>{state.text}</Status>
                  </div>
                  {check && !check.ready ? (
                    <p className="text-sm break-words text-muted">{check.message}</p>
                  ) : null}
                </div>
                <Button
                  disabled={!!busy}
                  aria-label={`Remove ${host}`}
                  onClick={() => void removeDomain(host)}
                >
                  Remove
                </Button>
              </div>
            );
          })}
          {app.url?.startsWith("https://") ? (
            <form
              className="space-y-3"
              onSubmit={async (event) => {
                event.preventDefault();
                if (domain.trim() && !busy && (await act("add-domain", { domain }))) {
                  setDomain("");
                  checks.reload();
                }
              }}
            >
              <Field
                label="Domain name"
                hint={
                  `Point a CNAME to cname.${session.baseDomain}, or an A or AAAA record to this server. ` +
                  "Caddy sets up HTTPS automatically. Your original address stays active."
                }
              >
                <input
                  className={inputClass}
                  value={domain}
                  onChange={(event) => setDomain(event.target.value)}
                  placeholder="www.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </Field>
              <Button
                type="submit"
                disabled={!domain.trim() || !!busy}
                busy={busy === "add-domain"}
              >
                Add domain
              </Button>
            </form>
          ) : (
            <p>Set a base domain and enable TLS to add custom domains.</p>
          )}
          {app.domains?.length ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <div className="min-w-0 flex-1 basis-64">
                <p className="font-medium">
                  {app.cloudflareOnly ? "Cloudflare traffic only" : "Open to direct traffic"}
                </p>
                <p className="text-muted">
                  {app.cloudflareOnly
                    ? "Custom domains refuse connections from outside Cloudflare's network. The original address is not restricted."
                    : "Restrict custom domains to connections from Cloudflare's network. Turn on Cloudflare's proxy for each domain first. Cloudflare Tunnel is not supported."}
                </p>
              </div>
              <Button
                busy={busy === "cloudflare-only"}
                disabled={!!busy}
                onClick={async () => {
                  if (await act("cloudflare-only", { cloudflareOnly: !app.cloudflareOnly })) {
                    checks.reload();
                  }
                }}
              >
                {app.cloudflareOnly ? "Allow direct traffic" : "Require Cloudflare"}
              </Button>
            </div>
          ) : null}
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
                {app.requireSignIn ? (
                  <>
                    Only the app visitors listed in{" "}
                    <a href="#/settings" className="text-accent hover:underline">
                      Settings
                    </a>{" "}
                    can open it.
                  </>
                ) : session.signInReady ? (
                  "Anyone with the address can open it."
                ) : (
                  <>
                    Anyone with the address can open it.{" "}
                    <a href="#/settings" className="text-accent hover:underline">
                      Set up a sign-in provider in Settings
                    </a>{" "}
                    to restrict access.
                  </>
                )}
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
      {detail ? (
        <StorageCard
          key={JSON.stringify(detail.storage)}
          name={name}
          storage={detail.storage}
          onSaved={onUpdated}
        />
      ) : (
        <Card title="Storage">
          {detailError ? (
            <div className="p-4">
              <ErrorNote message={detailError} onRetry={onRetryDetail} />
            </div>
          ) : (
            <Loading />
          )}
        </Card>
      )}
      <Card title="Danger zone" className="border-bad/30">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="font-medium">Remove this app</p>
            <p className="text-muted">
              Deletes the container, its address and the images built for it. Storage volumes stay
              on the server.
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

function StorageCard({
  name,
  storage,
  onSaved,
}: {
  name: string;
  storage: AppDetail["storage"];
  onSaved: () => void;
}) {
  const current = storage.map((entry) => entry.path);
  const [paths, setPaths] = useState(current);
  const [draft, setDraft] = useState("");
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const path = draft.trim();
  const problem = path ? storagePathProblem(path, paths) : undefined;
  const added = paths.filter((entry) => !current.includes(entry));
  const removed = current.filter((entry) => !paths.includes(entry));
  const changed = added.length > 0 || removed.length > 0;

  const save = async () => {
    const ok = await confirm({
      title: "Apply storage changes?",
      body: (
        <>
          {added.length ? (
            <p className="font-medium text-bad">
              Files the running app already saved in {added.join(", ")} are not copied. They are
              deleted with the old container. Copy anything you need first.
            </p>
          ) : null}
          {removed.length ? (
            <p>
              {name} no longer sees the files stored in {removed.join(", ")}. The volumes stay on
              the server; add the same folder again to get them back.
            </p>
          ) : null}
          <p>{name} restarts and may be offline until it is ready.</p>
        </>
      ),
      action: "Apply and restart",
      danger: added.length > 0,
    });
    if (!ok) return;
    await run(
      "storage",
      async () => {
        await api(`/api/portal/apps/${encodeURIComponent(name)}/storage`, { storage: paths });
        onSaved();
      },
      `Applied. ${name} restarted with the new storage.`,
      { silentErrorToast: true },
    );
  };

  return (
    <Card title="Storage">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Files in these folders are kept in Docker volumes. Files anywhere else in the container
          are deleted on each deploy. Apps with storage are briefly offline during deploys, so that
          two containers never use the same files. Removing a folder here, or the app, keeps its
          volume on the server.
        </p>
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        {paths.map((entry) => (
          <div key={entry} className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="truncate font-mono text-[13px]">{entry}</p>
              <p className="truncate text-xs text-muted">
                {storage.find((saved) => saved.path === entry)?.volume ?? "Added when you save"}
              </p>
            </div>
            <Button
              variant="ghost"
              square
              disabled={!!busy}
              aria-label={`Remove ${entry}`}
              onClick={() => setPaths(paths.filter((other) => other !== entry))}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        ))}
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!path || problem || busy) return;
            setPaths([...paths, path]);
            setDraft("");
          }}
        >
          <Field
            label="Folder in the container"
            error={problem}
            hint="Use the folder your app writes to, such as /data for a SQLite file."
          >
            <input
              className={`${inputClass} font-mono text-xs`}
              value={draft}
              aria-invalid={problem ? true : undefined}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="/data"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="submit" disabled={!path || !!problem || !!busy}>
              <Plus className="size-3.5" />
              Add folder
            </Button>
            <div className="flex items-center gap-2">
              {changed ? (
                <>
                  <span className="text-xs text-muted">Unsaved changes</span>
                  <Button
                    disabled={!!busy}
                    onClick={() => {
                      setPaths(current);
                      clearFailure();
                    }}
                  >
                    Discard
                  </Button>
                </>
              ) : null}
              <Button
                variant="primary"
                disabled={!changed}
                busy={busy === "storage"}
                onClick={save}
              >
                Save and restart
              </Button>
            </div>
          </div>
        </form>
      </div>
    </Card>
  );
}

type TrafficStats = {
  waf: boolean;
  analytics: boolean;
  available: boolean;
  geo: boolean;
  blockedIps: string[];
  requests: number;
  unique: number;
  forbidden: number;
  errors: number;
  top: { ip: string; country: string; requests: number; last: string }[];
};
function Traffic({ name }: { name: string }) {
  const path = "/api/portal/traffic";
  const { data, error, reload } = usePoll<TrafficStats>(
    path + "?name=" + encodeURIComponent(name),
    15000,
  );
  const { busy, run, failure } = useAction();
  const [draft, setDraft] = useState<string>();
  const save = (patch: Partial<Pick<TrafficStats, "analytics" | "waf" | "blockedIps">>) =>
    run(
      "save",
      async () => {
        await api(path, { name, ...patch });
        if (patch.blockedIps) setDraft(undefined);
        reload();
      },
      "Traffic settings saved",
    );
  if (!data) return error ? <ErrorNote message={error} onRetry={reload} /> : <Loading />;
  return (
    <div className="space-y-4">
      <ErrorNote message={error || failure?.message} onRetry={reload} />
      <Card title="Web application firewall">
        <div className="space-y-3 p-4">
          <p className="text-muted">
            Block common probes for private files such as .env and .git, TRACE, TRACK and CONNECT
            requests, and the addresses below. Uses direct connections. Behind a proxy, blocking its
            address can block all visitors.
          </p>
          <Button disabled={!!busy} onClick={() => void save({ waf: !data.waf })}>
            {data.waf ? "Disable WAF" : "Enable WAF"}
          </Button>
          <Field
            label="Blocked IPs and CIDR networks"
            hint="One per line, up to 64. Only enforced when the WAF is on."
          >
            <textarea
              className={inputClass}
              rows={3}
              value={draft ?? data.blockedIps.join("\n")}
              placeholder="192.0.2.1"
              onChange={(e) => setDraft(e.target.value)}
            />
          </Field>
          <Button
            disabled={!!busy || draft === undefined}
            onClick={() => void save({ blockedIps: (draft ?? "").split(/\s+/).filter(Boolean) })}
          >
            Save blocklist
          </Button>
        </div>
      </Card>
      <Card title="Traffic analytics">
        <div className="space-y-3 p-4">
          <p className="text-muted">
            Counts direct connections by IP. The server keeps up to 8,192 requests across apps in
            memory. Shows up to 24 hours since enabling or restarting. Proxies may hide visitor
            addresses.
          </p>
          <Button
            disabled={!!busy || (!data.available && !data.analytics)}
            onClick={() => void save({ analytics: !data.analytics })}
          >
            {data.analytics ? "Disable analytics" : "Enable analytics"}
          </Button>
          {!data.available && <p>Analytics listener unavailable. Check the p0server journal.</p>}
          {data.analytics && (
            <>
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  ["Requests", data.requests],
                  ["Unique IPs", data.unique],
                  ["403 responses", data.forbidden],
                  ["Server errors", data.errors],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-page p-3">
                    <dt className="text-xs text-muted">{label}</dt>
                    <dd className="text-lg font-medium tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
              <p className="text-xs text-muted">
                403 includes refusals by the app.{" "}
                {!data.geo &&
                  "Add country.mmdb to the server data directory and restart for country codes."}
              </p>
              {data.top.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr>
                        <th>Top IPs</th>
                        <th>Country</th>
                        <th>Requests</th>
                        <th>Last seen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.top.map((row) => (
                        <tr key={row.ip} className="border-t border-line">
                          <td className="py-2 pr-3 font-mono">{row.ip}</td>
                          <td>{row.country || "—"}</td>
                          <td>{row.requests}</td>
                          <td>
                            <Ago at={row.last} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p>No requests recorded yet.</p>
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
