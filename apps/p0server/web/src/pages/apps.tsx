import { Box, ChevronRight, Lock, Plus } from "lucide-react";
import { useState } from "react";

import { api, APPS, type AppList, type AppView, type Session, usePoll, useBuilds } from "../api";
import { BuildList } from "../builds";
import { ConnectSteps } from "../connect";
import { imageLabel, parseEnv } from "../format";
import {
  Address,
  Ago,
  appState,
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
  usePageTitle,
} from "../ui";

export function AppsPage({ session }: { session: Session }) {
  usePageTitle("Apps");
  const { data, error, reload } = usePoll<AppList>(APPS);
  const { builds } = useBuilds();
  const [deploying, setDeploying] = useState(false);
  const engineDown = data && !data.engine.available;

  return (
    <>
      <PageHeader title="Apps" subtitle="What p0server runs, each at its own address.">
        <Button variant="primary" disabled={engineDown} onClick={() => setDeploying(true)}>
          <Plus className="size-4" />
          Deploy an image
        </Button>
      </PageHeader>
      <ErrorNote message={error} />
      {engineDown ? (
        <Note title="Docker isn't available">
          {data.engine.message ?? "p0server can't reach Docker on this machine."}
        </Note>
      ) : null}
      <Card>
        {data?.apps.length ? (
          <AppRows apps={data.apps} />
        ) : data ? (
          <div className="px-4 py-8 sm:px-8">
            <Empty icon={Box} title="No apps yet">
              Deploy a project from p0code, or run a public image with “Deploy an image”.
            </Empty>
            <div className="mx-auto max-w-lg">
              <ConnectSteps />
            </div>
          </div>
        ) : (
          <Loading />
        )}
      </Card>
      {builds?.length ? (
        <Card title="Recent builds" className="mt-4">
          <BuildList builds={builds.slice(0, 8)} showName />
        </Card>
      ) : null}
      {deploying ? (
        <DeployDialog
          session={session}
          apps={data?.apps ?? []}
          onClose={() => setDeploying(false)}
          onDone={(name) => {
            setDeploying(false);
            reload();
            window.location.hash = `#/apps/${name}`;
          }}
        />
      ) : null}
    </>
  );
}

/** Apps as rows: a table's columns on wide screens, stacked on a phone. */
export function AppRows({ apps, compact }: { apps: AppView[]; compact?: boolean }) {
  return (
    <ul className="divide-y divide-line">
      {!compact ? (
        <li
          aria-hidden="true"
          className="hidden grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.4fr)_7rem_1rem] gap-4 px-4 py-2 text-xs font-medium text-muted md:grid"
        >
          <span>Name</span>
          <span>Status</span>
          <span>Source</span>
          <span>Deployed</span>
        </li>
      ) : null}
      {apps.map((app) => {
        const state = appState(app);
        const image = imageLabel(app.image);
        return (
          <li key={app.name} className="relative hover:bg-raised">
            <div
              className={
                compact
                  ? "flex items-center gap-3 px-4 py-3"
                  : "grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.4fr)_7rem_1rem] md:items-center"
              }
            >
              <div className="min-w-0 flex-1">
                <a
                  href={`#/apps/${app.name}`}
                  className="font-medium after:absolute after:inset-0 hover:underline"
                >
                  {app.name}
                </a>
                <div className="relative z-10 flex min-w-0 items-center gap-2 text-[13px]">
                  <Address url={app.url} />
                  {app.requireSignIn ? (
                    <Badge>
                      <Lock className="size-3" />
                      Sign-in
                    </Badge>
                  ) : null}
                </div>
              </div>
              <div className={compact ? "shrink-0" : ""}>
                <Status tone={state.tone}>{state.label}</Status>
              </div>
              {compact ? null : (
                <>
                  <div
                    className={`min-w-0 truncate text-muted ${image.built ? "" : "font-mono text-xs"}`}
                  >
                    {image.built ? "Uploaded project" : image.text}
                  </div>
                  <div className="text-muted max-md:text-xs">
                    <span className="md:sr-only">Deployed </span>
                    <Ago at={app.deployedAt} />
                  </div>
                  <ChevronRight className="hidden size-4 text-muted md:block" />
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function DeployDialog({
  session,
  apps,
  onClose,
  onDone,
}: {
  session: Session;
  apps: AppView[];
  onClose: () => void;
  onDone: (name: string) => void;
}) {
  const { busy, run } = useAction();
  const [name, setName] = useState("");
  const [envError, setEnvError] = useState<string>();
  // Replacing an app keeps its subdomain and sign-in unless changed, so show what it keeps.
  const existing = apps.find((app) => app.name === name);
  const [signIn, setSignIn] = useState<boolean>();
  const requireSignIn = signIn ?? existing?.requireSignIn ?? false;

  return (
    <Modal title="Deploy an image" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const text = (key: string) => String(form.get(key) ?? "").trim();
          let env: Record<string, string> | undefined;
          try {
            const raw = String(form.get("env") ?? "");
            env = raw.trim() ? parseEnv(raw) : undefined;
            setEnvError(undefined);
          } catch (error) {
            setEnvError(error instanceof Error ? error.message : String(error));
            return;
          }
          void run(
            "deploy",
            async () => {
              await api(APPS, {
                name: text("name"),
                source: { _tag: "image", image: text("image") },
                ...(text("port") ? { port: Number(text("port")) } : {}),
                ...(text("subdomain") ? { subdomain: text("subdomain") } : {}),
                ...(env ? { env } : {}),
                // Omitted unless chosen or known, so a replace never clears protection it couldn't see.
                ...(session.signInReady && (signIn !== undefined || existing)
                  ? { requireSignIn }
                  : {}),
              });
              onDone(text("name"));
            },
            `Deployed ${text("name")}.`,
          );
        }}
      >
        <p className="text-muted">
          Runs a public image from a registry. To deploy a project from source, use p0code.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Name"
            hint="Lowercase letters, digits and dashes."
            error={existing ? `${name} exists. Deploying replaces it.` : undefined}
          >
            <input
              name="name"
              className={inputClass}
              required
              maxLength={48}
              pattern="[a-z0-9][a-z0-9\-]*"
              placeholder="my-app"
              value={name}
              onChange={(event) => setName(event.target.value.toLowerCase())}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Image" hint="From Docker Hub or any registry.">
            <input
              name="image"
              className={inputClass}
              required
              placeholder="traefik/whoami:latest"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Subdomain"
            hint={
              existing
                ? `Keeps ${existing.subdomain}.${session.baseDomain} unless set`
                : `${name || "name"}.${session.baseDomain} unless set`
            }
          >
            <input
              name="subdomain"
              className={inputClass}
              placeholder={existing?.subdomain ?? (name || "Same as the name")}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Container port" hint="Found from the image when it exposes one.">
            <input
              name="port"
              type="number"
              min={1}
              max={65535}
              className={inputClass}
              placeholder="e.g. 3000"
            />
          </Field>
        </div>
        <Field
          label="Environment variables"
          hint="One KEY=value per line. You can paste an .env file."
          error={envError}
        >
          <textarea
            name="env"
            rows={4}
            spellCheck={false}
            placeholder={"DATABASE_URL=postgres://…\nNODE_ENV=production"}
            aria-invalid={envError ? true : undefined}
            className={`${inputClass} font-mono text-xs`}
          />
        </Field>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            name="requireSignIn"
            className="mt-1"
            checked={requireSignIn}
            onChange={(event) => setSignIn(event.target.checked)}
            disabled={!session.signInReady}
          />
          <span>
            Require sign-in
            <span className="block text-xs text-muted">
              {session.signInReady
                ? "Only the visitors listed in Settings can open it."
                : "Set up a sign-in provider in Settings first."}
            </span>
          </span>
        </label>
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy === "deploy"}>
            {busy === "deploy" ? "Deploying…" : "Deploy"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
