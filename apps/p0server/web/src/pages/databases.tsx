import { ArrowLeft, ChevronRight, Database, Play, Plus, Square, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

import {
  api,
  type AppList,
  APPS,
  type DatabaseEngine,
  DATABASES,
  type DatabaseView,
  useDatabases,
  usePoll,
} from "../api";
import { databaseState, ENGINES } from "../databases";
import { appNameProblem, databaseNameProblem, databaseUrlProblem } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  Modal,
  Note,
  PageHeader,
  Status,
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const databasePath = (name: string) => `${DATABASES}/${encodeURIComponent(name)}`;
const databaseLink = (name: string) => `#/databases/${encodeURIComponent(name)}`;
const names = (list: string[]) => new Intl.ListFormat("en").format(list);
const COLUMNS =
  "md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_1rem] gap-x-4";

function appSummary({ approvedApps, linkedApps }: DatabaseView): string {
  if (linkedApps.length) return names(linkedApps);
  if (approvedApps.length) return `${approvedApps.length} approved, none linked`;
  return "No apps approved";
}

export function DatabasesPage() {
  usePageTitle("Databases");
  const { data, error, reload } = useDatabases();
  const [adding, setAdding] = useState(false);
  const addButton = (
    <Button variant="primary" disabled={!data} onClick={() => setAdding(true)}>
      <Plus className="size-4" />
      Add database
    </Button>
  );
  return (
    <>
      <PageHeader title="Databases" subtitle="Linked apps receive DATABASE_URL when they start.">
        {data?.length ? addButton : null}
      </PageHeader>
      <ErrorNote message={error} onRetry={reload} />
      <Card>
        {data?.length ? (
          <ul className="divide-y divide-line">
            <li
              aria-hidden="true"
              className={`hidden px-4 py-2 text-xs font-medium text-muted md:grid ${COLUMNS}`}
            >
              <span>Name</span>
              <span>Engine</span>
              <span>Status</span>
              <span>Linked apps</span>
            </li>
            {data.map((database) => {
              const state = databaseState(database);
              return (
                <li
                  key={database.name}
                  className={`relative grid grid-cols-2 gap-y-1 px-4 py-3 hover:bg-raised md:items-center ${COLUMNS}`}
                >
                  <a
                    href={databaseLink(database.name)}
                    className="min-w-0 truncate font-medium after:absolute after:inset-0 hover:underline"
                  >
                    {database.name}
                  </a>
                  <span className="flex items-center gap-2">
                    {ENGINES[database.engine]}
                    {database.kind === "external" ? <Badge>External</Badge> : null}
                  </span>
                  <Status tone={state.tone}>{state.label}</Status>
                  <span className="min-w-0 truncate text-muted">{appSummary(database)}</span>
                  <ChevronRight className="hidden size-4 text-muted md:block" />
                </li>
              );
            })}
          </ul>
        ) : data ? (
          <Empty icon={Database} title="No databases yet" action={addButton}>
            Run Postgres or MySQL on this server, or connect one you already have, such as Neon.
          </Empty>
        ) : error ? null : (
          <Loading />
        )}
      </Card>
      {adding && data ? (
        <AddDialog databases={data} reload={reload} onClose={() => setAdding(false)} />
      ) : null}
    </>
  );
}

function AddDialog({
  databases,
  reload,
  onClose,
}: {
  databases: DatabaseView[];
  reload: () => void;
  onClose: () => void;
}) {
  const { busy, failure, clearFailure, run } = useAction();
  const [kind, setKind] = useState<DatabaseView["kind"]>("managed");
  const [name, setName] = useState("");
  const [engine, setEngine] = useState<DatabaseEngine>("postgres");
  const [url, setUrl] = useState("");
  // Closing doesn't cancel the request, so a late answer must not navigate.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    onClose();
  };

  const trimmedUrl = url.trim();
  // The new database can show up in the list before its own request answers.
  const taken = !busy && databases.some((db) => db.name === name);
  const nameError = taken
    ? "This name is in use. Open that database from the list to manage it."
    : name
      ? databaseNameProblem(name)
      : undefined;
  const urlError = trimmedUrl ? databaseUrlProblem(trimmedUrl) : undefined;
  const external = kind === "external";
  const blocked = !name || Boolean(nameError) || (external && (!trimmedUrl || Boolean(urlError)));

  return (
    <Modal title="Add a database" onClose={close}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked || busy) return;
          void run(
            "add",
            async () => {
              try {
                await api<DatabaseView>(
                  DATABASES,
                  external ? { name, url: trimmedUrl } : { name, engine },
                );
              } finally {
                reload();
              }
              if (closed.current) return;
              window.location.hash = databaseLink(name);
            },
            `Added ${name}.`,
          );
        }}
      >
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        <fieldset disabled={!!busy} className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Where it runs">
            {(
              [
                ["managed", "On this server", "p0server runs it in Docker."],
                ["external", "External", "Neon or any Postgres or MySQL."],
              ] as const
            ).map(([value, label, detail]) => (
              <label
                key={value}
                className="flex cursor-pointer items-start gap-2 rounded-lg border border-line px-3 py-2 has-checked:border-accent has-checked:bg-accent/6"
              >
                <input
                  type="radio"
                  name="kind"
                  className="mt-1"
                  checked={kind === value}
                  onChange={() => {
                    setKind(value);
                    setUrl("");
                    clearFailure();
                  }}
                />
                <span>
                  <span className="font-medium">{label}</span>
                  <span className="block text-xs text-muted">{detail}</span>
                </span>
              </label>
            ))}
          </div>
          <Field label="Name" hint="Lowercase letters, digits and dashes." error={nameError}>
            <input
              data-autofocus
              className={inputClass}
              required
              maxLength={32}
              placeholder="main"
              value={name}
              aria-invalid={nameError ? true : undefined}
              onChange={(event) => setName(event.target.value.trim().toLowerCase())}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          {external ? (
            <UrlField url={url} onChange={setUrl} error={urlError} />
          ) : (
            <Field label="Engine">
              <select
                className={inputClass}
                value={engine}
                onChange={(event) =>
                  setEngine(event.target.value === "mysql" ? "mysql" : "postgres")
                }
              >
                <option value="postgres">Postgres</option>
                <option value="mysql">MySQL</option>
              </select>
            </Field>
          )}
        </fieldset>
        {busy && !external ? (
          <p role="status" className="text-xs text-muted">
            Downloading {ENGINES[engine]} and starting it. The first time can take a few minutes.
            You can close this dialog, but keep the tab open.
          </p>
        ) : null}
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={close}>{busy ? "Close" : "Cancel"}</Button>
          <Button type="submit" variant="primary" disabled={blocked} busy={busy === "add"}>
            {external ? "Connect database" : "Create database"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function UrlField({
  url,
  onChange,
  error,
}: {
  url: string;
  onChange: (url: string) => void;
  error: string | undefined;
}) {
  return (
    <Field
      label="Connection string"
      error={error}
      hint="Saved on the server and never shown again. The connection isn't tested."
    >
      <input
        type="password"
        className={`${inputClass} font-mono text-xs`}
        required
        placeholder="postgresql://user:password@host/database"
        value={url}
        aria-invalid={error ? true : undefined}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="new-password"
        spellCheck={false}
      />
    </Field>
  );
}

export function DatabaseDetailPage({ name }: { name: string }) {
  usePageTitle(name);
  const { data, error, reload } = useDatabases();
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const database = data?.find((db) => db.name === name);

  const act = (action: "start" | "stop" | "forget", done: string) =>
    run(
      action,
      async () => {
        try {
          await api(`${databasePath(name)}/actions`, { action });
          if (action === "forget") window.location.hash = "#/databases";
        } finally {
          reload();
        }
      },
      done,
      { silentErrorToast: true },
    );
  const stop = async (linkedApps: string[]) => {
    const ok = await confirm({
      title: `Stop ${name}?`,
      body: linkedApps.length
        ? `${names(linkedApps)} can't reach the database until you start it again.`
        : "No apps are linked. You can start it again at any time.",
      action: "Stop database",
      danger: true,
    });
    if (ok) await act("stop", `Stopped ${name}.`);
  };
  const forget = async () => {
    const ok = await confirm({
      title: `Forget ${name}?`,
      body: "Deletes the saved connection string from this server. The external database and its data are not touched.",
      action: "Forget database",
      danger: true,
    });
    if (ok) await act("forget", `Forgot ${name}.`);
  };

  const back = (
    <a href="#/databases" className="mb-3 inline-flex items-center gap-1 text-muted hover:text-ink">
      <ArrowLeft className="size-3.5" />
      Databases
    </a>
  );
  if (!database) {
    return (
      <>
        {back}
        <ErrorNote message={error} onRetry={reload} />
        {data ? (
          <Card>
            <Empty icon={Database} title={`There is no database named ${name}`} />
          </Card>
        ) : error ? null : (
          <Card>
            <Loading />
          </Card>
        )}
      </>
    );
  }

  const state = databaseState(database);
  const managed = database.kind === "managed";
  const up = database.state === "running" || database.state === "starting";
  const down = database.state === "stopped" || database.state === "missing";
  return (
    <>
      {back}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
            <Status tone={state.tone}>{state.label}</Status>
            <span className="text-muted">
              {ENGINES[database.engine]}, {managed ? "on this server" : "external"}
            </span>
          </div>
        </div>
        {managed ? (
          <div className="flex flex-wrap items-center gap-2">
            {down ? null : (
              <Button
                disabled={!!busy}
                busy={busy === "stop"}
                onClick={() => void stop(database.linkedApps)}
              >
                {busy === "stop" ? null : <Square className="size-3.5" />}
                Stop
              </Button>
            )}
            {up ? null : (
              <Button
                variant="primary"
                disabled={!!busy}
                busy={busy === "start"}
                onClick={() => void act("start", `Started ${name}.`)}
              >
                {busy === "start" ? null : <Play className="size-3.5" />}
                {database.state === "stopped" ? "Start" : "Retry start"}
              </Button>
            )}
          </div>
        ) : null}
      </div>
      <ErrorNote message={error} onRetry={reload} />
      <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
      {managed && !up && database.linkedApps.length ? (
        <Note tone="warn" title="Linked apps may not work">
          {names(database.linkedApps)} may not be able to reach this database.
        </Note>
      ) : null}
      <div className="space-y-4">
        <AccessCard database={database} reload={reload} />
        {managed ? (
          <Card title="Backups">
            <p className="p-4 text-muted">
              p0server doesn't back up this database, and it can't be deleted from the panel. Set up
              your own backups for data you need to keep.
            </p>
          </Card>
        ) : (
          <>
            <UrlCard database={database} reload={reload} />
            <Card title="Danger zone" className="border-bad/30">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="min-w-0 flex-1 basis-64">
                  <p className="font-medium">Forget this database</p>
                  <p className="text-muted">
                    {database.approvedApps.length
                      ? "Revoke access for every app first."
                      : "Deletes the saved connection string. The external database is not touched."}
                  </p>
                </div>
                <Button
                  variant="danger"
                  disabled={!!busy || database.approvedApps.length > 0}
                  busy={busy === "forget"}
                  onClick={() => void forget()}
                >
                  {busy === "forget" ? null : <Trash2 className="size-3.5" />}
                  Forget database
                </Button>
              </div>
            </Card>
          </>
        )}
      </div>
    </>
  );
}

function AccessCard({ database, reload }: { database: DatabaseView; reload: () => void }) {
  const { name, approvedApps, linkedApps } = database;
  const apps = usePoll<AppList>(APPS, 15000).data?.apps;
  const [draft, setDraft] = useState("");
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const app = draft.trim();
  const problem = !app
    ? undefined
    : approvedApps.includes(app)
      ? "Already approved."
      : appNameProblem(app);

  const grant = (target: string, approved: boolean) =>
    run(
      target,
      async () => {
        await api<DatabaseView>(`${databasePath(name)}/grants`, { app: target, approved });
        if (approved) setDraft("");
        reload();
      },
      approved ? `Approved ${target}.` : `Revoked access for ${target}.`,
      { silentErrorToast: true },
    );
  const revoke = async (target: string) => {
    const ok = await confirm({
      title: `Revoke access for ${target}?`,
      body: `${target} can't link to ${name} until you approve it again. Data it already saved is kept.`,
      action: "Revoke access",
      danger: true,
    });
    if (ok) await grant(target, false);
  };

  return (
    <Card title="App access">
      <div className="space-y-3 border-b border-line p-4">
        <p className="text-muted">
          {database.kind === "managed"
            ? "Each approved app gets its own database and login, separate from other apps."
            : "All linked apps use the same connection string, so they share the same data."}{" "}
          Anyone who can deploy to an approved app can read and change the data it reaches.
        </p>
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (app && !problem && !busy) void grant(app, true);
          }}
        >
          <Field
            label="Approve an app"
            error={problem}
            hint="Then link it from the app's Environment tab. The app doesn't have to exist yet."
          >
            <div className="flex gap-2">
              <input
                className={inputClass}
                list="database-app-names"
                maxLength={48}
                placeholder="my-app"
                value={draft}
                aria-invalid={problem ? true : undefined}
                onChange={(event) => {
                  setDraft(event.target.value.toLowerCase());
                  clearFailure();
                }}
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                type="submit"
                disabled={!app || !!problem || !!busy}
                busy={!!busy && busy === app}
              >
                Approve
              </Button>
            </div>
          </Field>
          <datalist id="database-app-names">
            {apps
              ?.filter((entry) => !approvedApps.includes(entry.name))
              .map((entry) => (
                <option key={entry.name} value={entry.name} />
              ))}
          </datalist>
        </form>
      </div>
      {approvedApps.length ? (
        <ul className="divide-y divide-line">
          {approvedApps.map((target) => {
            const linked = linkedApps.includes(target);
            const missing = apps && !apps.some((entry) => entry.name === target);
            const environment = `#/apps/${encodeURIComponent(target)}/environment`;
            return (
              <li
                key={target}
                className="flex min-h-13 items-center justify-between gap-3 px-4 py-2"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                  {missing ? (
                    <span className="truncate font-medium">{target}</span>
                  ) : (
                    <a href={environment} className="truncate font-medium hover:underline">
                      {target}
                    </a>
                  )}
                  <Status tone={linked ? "good" : "idle"}>
                    {linked ? "Linked" : missing ? "Approved, app not created yet" : "Not linked"}
                  </Status>
                </div>
                {linked ? (
                  <a
                    href={environment}
                    className="shrink-0 text-[13px] font-medium text-accent hover:underline"
                  >
                    Unlink to revoke
                  </a>
                ) : (
                  <Button
                    variant="ghost"
                    aria-label={`Revoke access for ${target}`}
                    disabled={!!busy}
                    busy={busy === target}
                    onClick={() => void revoke(target)}
                  >
                    Revoke
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-muted">No apps approved yet.</p>
      )}
    </Card>
  );
}

function UrlCard({ database, reload }: { database: DatabaseView; reload: () => void }) {
  const { name, engine, linkedApps } = database;
  const [url, setUrl] = useState("");
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  // Linked apps keep the old string until their containers are recreated.
  const [outdated, setOutdated] = useState<string[]>([]);
  const trimmed = url.trim();
  const problem = trimmed ? databaseUrlProblem(trimmed, engine) : undefined;

  const save = async () => {
    const ok = await confirm({
      title: `Replace the connection string for ${name}?`,
      body: linkedApps.length
        ? `${names(linkedApps)} will use the old connection string until you redeploy. No data is copied.`
        : "No data is copied.",
      action: "Replace",
    });
    if (!ok) return;
    await run(
      "url",
      async () => {
        try {
          await api(`${databasePath(name)}/url`, { url: trimmed });
          setUrl("");
          setOutdated(linkedApps);
        } finally {
          reload();
        }
      },
      `Replaced the connection string for ${name}.`,
      { silentErrorToast: true },
    );
  };

  return (
    <Card title="Replace connection string">
      <form
        className="space-y-3 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed && !problem && !busy) void save();
        }}
      >
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        {outdated.length ? (
          <Note
            tone="warn"
            title="Redeploy linked apps to use the new connection string"
            className="mb-0"
            action={
              <Button variant="ghost" onClick={() => setOutdated([])}>
                Dismiss
              </Button>
            }
          >
            <span className="flex flex-wrap gap-x-3">
              {outdated.map((app) => (
                <a
                  key={app}
                  href={`#/apps/${encodeURIComponent(app)}`}
                  className="text-accent hover:underline"
                >
                  {app}
                </a>
              ))}
            </span>
          </Note>
        ) : null}
        <UrlField url={url} onChange={setUrl} error={problem} />
        <div className="flex justify-end">
          <Button type="submit" disabled={!trimmed || !!problem} busy={busy === "url"}>
            Replace
          </Button>
        </div>
      </form>
    </Card>
  );
}
