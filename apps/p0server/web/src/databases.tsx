import { useState } from "react";

import { api, type DatabaseView, useDatabases } from "./api";
import {
  Button,
  Card,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  Note,
  type Tone,
  useAction,
  useFeedback,
} from "./ui";

export const ENGINES = { postgres: "Postgres", mysql: "MySQL" };

export function databaseState(database: DatabaseView): { tone: Tone; label: string } {
  switch (database.state) {
    case "running":
      return { tone: "good", label: "Running" };
    case "starting":
      return { tone: "warn", label: "Starting" };
    case "unhealthy":
      return { tone: "bad", label: "Unhealthy" };
    case "stopped":
      return { tone: "idle", label: "Stopped" };
    case "missing":
      return { tone: "bad", label: "Container missing" };
    case "external":
      return { tone: "idle", label: "Not monitored" };
    default:
      return { tone: "warn", label: "Unknown" };
  }
}

/** Links an app to one of the databases it is approved for. */
export function AppDatabaseCard({
  name,
  linked,
  ownUrl,
  onSaved,
}: {
  name: string;
  linked: string;
  /** The app's own variables already set DATABASE_URL. */
  ownUrl: boolean;
  onSaved: () => void;
}) {
  const { data, error, reload } = useDatabases();
  const [choice, setChoice] = useState(linked);
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const approved = data?.filter((db) => db.approvedApps.includes(name) || db.name === linked);
  const chosen = approved?.find((db) => db.name === choice);
  const changed = choice !== linked;
  const offline = changed && chosen?.kind === "managed" && chosen.state !== "running";
  const blocked = offline || (ownUrl && choice !== "");

  const save = async () => {
    const ok = await confirm({
      title: choice ? `Link ${name} to ${choice}?` : `Unlink ${name} from ${linked}?`,
      body: (
        <>
          <p>
            {choice
              ? `${name} is recreated with DATABASE_URL pointing at ${choice}, so it restarts.`
              : `${name} is recreated without the DATABASE_URL from ${linked}, so it restarts.`}
          </p>
          {linked ? <p>Data in {linked} is not copied or moved.</p> : null}
        </>
      ),
      action: choice ? "Link and restart" : "Unlink and restart",
      danger: !choice,
    });
    if (!ok) return;
    await run(
      "database",
      async () => {
        await api(`/api/portal/apps/${encodeURIComponent(name)}/database`, { database: choice });
        reload();
        onSaved();
      },
      choice ? `Linked ${name} to ${choice}.` : `Unlinked ${name} from ${linked}.`,
      { silentErrorToast: true },
    );
  };

  return (
    <Card
      title="Database"
      action={
        <a
          href={`#/databases${linked ? `/${encodeURIComponent(linked)}` : ""}`}
          className="text-[13px] font-medium text-accent hover:underline"
        >
          {linked ? `Open ${linked}` : "Manage databases"}
        </a>
      }
    >
      <div className="space-y-3 p-4">
        <ErrorNote message={error} onRetry={reload} />
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        {ownUrl ? (
          <Note tone="warn" title="This app sets its own DATABASE_URL" className="mb-0">
            Remove that variable below and save before you link a database.
          </Note>
        ) : null}
        {approved?.length ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (changed && !blocked && !busy) void save();
            }}
          >
            <Field
              label="Linked database"
              error={offline ? `${choice} isn't running. Start it before linking.` : undefined}
              hint="p0server sets DATABASE_URL in the container. The value is never shown here."
            >
              <div className="flex flex-wrap gap-2">
                <select
                  className={`${inputClass} flex-1 basis-48`}
                  value={choice}
                  disabled={!!busy}
                  aria-invalid={offline ? true : undefined}
                  onChange={(event) => {
                    setChoice(event.target.value);
                    clearFailure();
                  }}
                >
                  <option value="">None</option>
                  {approved.map((db) => (
                    <option key={db.name} value={db.name}>
                      {db.name} ({ENGINES[db.engine]}, {db.kind})
                    </option>
                  ))}
                </select>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!changed || blocked}
                  busy={busy === "database"}
                >
                  Save and restart
                </Button>
              </div>
            </Field>
          </form>
        ) : approved ? (
          <p className="text-muted">
            {data?.length
              ? `${name} isn't approved for any database. Open a database and approve this app first.`
              : "No databases yet. Add one, then approve this app to link it."}
          </p>
        ) : error ? null : (
          <Loading />
        )}
      </div>
    </Card>
  );
}
