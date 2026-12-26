import { Box, ChevronRight, Lock, Plus, Search, Sparkles, X } from "lucide-react";
import { useMemo, useState } from "react";

import {
  api,
  APPS,
  type AppList,
  type AppView,
  type Build,
  buildRunning,
  type Session,
  useBuilds,
  usePoll,
} from "../api";
import { BuildList } from "../builds";
import { BASE_DOMAIN_COMMAND, ConnectSteps } from "../connect";
import {
  appNameProblem,
  imageLabel,
  imageProblem,
  parseEnv,
  storagePathProblem,
  subdomainProblem,
} from "../format";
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
  Modal,
  Note,
  PageHeader,
  Status,
  useAction,
  usePageTitle,
} from "../ui";

type AppFilter = "all" | "running" | "attention" | "stopped";

function needsAttention(app: AppView): boolean {
  const tone = appState(app).tone;
  return tone === "bad" || tone === "warn";
}

export function AppsPage({ session }: { session: Session }) {
  usePageTitle("Apps");
  const { data, error, reload } = usePoll<AppList>(APPS);
  const { builds } = useBuilds();
  const [deploying, setDeploying] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AppFilter>("all");
  const engineDown = data && !data.engine.available;
  const domainMissing = !session.baseDomain;
  const activeBuilds = useMemo(() => (builds ?? []).filter(buildRunning), [builds]);
  const recentBuilds = useMemo(() => (builds ?? []).filter((b) => !buildRunning(b)), [builds]);

  const apps = data?.apps ?? [];
  const counts = useMemo(() => {
    let running = 0;
    let attention = 0;
    let stopped = 0;
    for (const app of apps) {
      if (needsAttention(app)) attention += 1;
      if (app.state === "running") running += 1;
      else if (app.state === "exited" || app.state === "created") stopped += 1;
    }
    return { all: apps.length, running, attention, stopped };
  }, [apps]);

  const visibleApps = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return apps.filter((app) => {
      if (filter === "running" && app.state !== "running") return false;
      if (filter === "attention" && !needsAttention(app)) return false;
      if (filter === "stopped" && app.state !== "exited" && app.state !== "created") return false;
      if (needle) {
        const hay = `${app.name} ${app.subdomain} ${app.url} ${app.image}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [apps, filter, query]);

  const showToolbar = apps.length >= 2;

  return (
    <>
      <PageHeader title="Apps" subtitle="What p0server runs, each at its own address.">
        <Button
          variant="primary"
          disabled={engineDown || domainMissing}
          onClick={() => setDeploying(true)}
        >
          <Plus className="size-4" />
          Deploy an image
        </Button>
      </PageHeader>
      <ErrorNote message={error} onRetry={reload} />
      {engineDown ? (
        <Note title="Docker isn't available">
          <p>{data.engine.message ?? "p0server can't reach Docker on this machine."}</p>
          <p className="mt-1 text-xs">
            Check the Docker service on the server (
            <code className="font-mono text-ink">systemctl status docker</code>).
          </p>
        </Note>
      ) : null}
      {domainMissing ? (
        <Note tone="warn" title="Set a base domain before deploying">
          <p className="mb-2">
            Each app needs a subdomain under your server's base domain. Set one over SSH, then
            refresh this page:
          </p>
          <CopyField value={BASE_DOMAIN_COMMAND} label="Copy base-domain command" />
        </Note>
      ) : null}
      {activeBuilds.length ? (
        <Card title="Deploying now" className="mb-4 border-accent/35">
          <BuildList builds={activeBuilds} showName />
        </Card>
      ) : null}
      <Card>
        {data?.apps.length ? (
          <>
            {showToolbar ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <div className="relative min-w-48 flex-1 sm:max-w-xs">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
                  <input
                    type="search"
                    aria-label="Filter apps"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search apps, subdomains, images…"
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
                  aria-label="Filter by status"
                >
                  {(
                    [
                      ["all", `All (${counts.all})`],
                      ["running", `Running (${counts.running})`],
                      ...(counts.attention > 0
                        ? ([["attention", `Needs attention (${counts.attention})`]] as const)
                        : []),
                      ...(counts.stopped > 0
                        ? ([["stopped", `Stopped (${counts.stopped})`]] as const)
                        : []),
                    ] as const
                  ).map(([value, label]) => (
                    <Button
                      key={value}
                      small
                      variant={
                        filter === value ? (value === "attention" ? "danger" : "primary") : "ghost"
                      }
                      aria-pressed={filter === value}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            {visibleApps.length ? (
              <AppRows apps={visibleApps} builds={builds} />
            ) : (
              <Empty
                title="No matching apps"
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
                No apps match your current search or status filter.
              </Empty>
            )}
          </>
        ) : data ? (
          <div className="px-4 py-8 sm:px-8">
            <Empty icon={Box} title="No apps yet">
              Deploy a project from p0code, or test your server right away with “Deploy an image”.
            </Empty>
            <div className="mx-auto max-w-lg">
              <ConnectSteps
                baseDomain={session.baseDomain}
                engineAvailable={data.engine.available}
                engineVersion={data.engine.version}
                engineMessage={data.engine.message}
                onDeployImage={() => setDeploying(true)}
              />
            </div>
          </div>
        ) : (
          <Loading />
        )}
      </Card>
      {recentBuilds.length ? (
        <Card title="Recent builds" className="mt-4">
          <BuildList builds={recentBuilds.slice(0, 8)} showName />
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
            window.location.hash = `#/apps/${encodeURIComponent(name)}`;
          }}
        />
      ) : null}
    </>
  );
}

/** Apps as rows: a table's columns on wide screens, stacked on a phone. */
export function AppRows({
  apps,
  builds,
  compact,
}: {
  apps: AppView[];
  builds?: Build[] | undefined;
  compact?: boolean;
}) {
  const buildByApp = useMemo(() => {
    const map = new Map<string, Build>();
    for (const build of builds ?? []) {
      if (!map.has(build.name)) map.set(build.name, build);
    }
    return map;
  }, [builds]);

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
        const latestBuild = buildByApp.get(app.name);
        const building = latestBuild && buildRunning(latestBuild);
        const deployFailed =
          latestBuild &&
          latestBuild.state === "failed" &&
          Date.parse(latestBuild.at) > Date.parse(app.deployedAt);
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
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={`#/apps/${encodeURIComponent(app.name)}`}
                    className="font-medium after:absolute after:inset-0 hover:underline"
                  >
                    {app.name}
                  </a>
                  {building ? (
                    <Badge className="border-warn/35 bg-warn/10 text-warn">
                      {latestBuild.state === "deploying" ? "Starting update…" : "Building…"}
                    </Badge>
                  ) : deployFailed ? (
                    <Badge className="border-bad/35 bg-bad/10 text-bad">Last deploy failed</Badge>
                  ) : null}
                </div>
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
                    className={cx(
                      "min-w-0 truncate text-muted",
                      !image.built && "font-mono text-xs",
                    )}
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
  const { busy, failure, clearFailure, run } = useAction();
  const [name, setName] = useState("");
  const [image, setImage] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [port, setPort] = useState("");
  const [envText, setEnvText] = useState("");
  const [envError, setEnvError] = useState<string>();
  const [storageText, setStorageText] = useState("");
  // Replacing an app keeps its subdomain and sign-in unless changed, so show what it keeps.
  const existing = apps.find((app) => app.name === name.trim());
  const [signIn, setSignIn] = useState<boolean>();
  const requireSignIn = signIn ?? existing?.requireSignIn ?? false;

  const trimmedName = name.trim();
  const trimmedImage = image.trim();
  const trimmedSubdomain = subdomain.trim();
  const effectiveSubdomain = trimmedSubdomain || existing?.subdomain || trimmedName;

  const nameError = trimmedName ? appNameProblem(trimmedName) : undefined;
  const imageError = trimmedImage ? imageProblem(trimmedImage) : undefined;
  const subdomainError =
    subdomainProblem(trimmedSubdomain) ??
    (effectiveSubdomain &&
    apps.some((app) => app.name !== trimmedName && app.subdomain === effectiveSubdomain)
      ? `Subdomain “${effectiveSubdomain}” is already used by another app.`
      : undefined);
  const storage = existing ? [] : storageText.split(/[\s,]+/).filter(Boolean);
  const storageError = storage
    .map((path, index) => storagePathProblem(path, storage.slice(0, index)))
    .find(Boolean);
  const canQuickFill = !trimmedName && !trimmedImage && !apps.some((app) => app.name === "whoami");

  return (
    <Modal title="Deploy an image" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (nameError || imageError || subdomainError || storageError) return;
          let env: Record<string, string> | undefined;
          try {
            env = envText.trim() ? parseEnv(envText) : undefined;
            setEnvError(undefined);
          } catch (error) {
            setEnvError(error instanceof Error ? error.message : String(error));
            return;
          }
          void run(
            "deploy",
            async () => {
              await api(APPS, {
                name: trimmedName,
                source: { _tag: "image", image: trimmedImage },
                ...(port.trim() ? { port: Number(port.trim()) } : {}),
                ...(trimmedSubdomain ? { subdomain: trimmedSubdomain } : {}),
                ...(env ? { env } : {}),
                ...(storage.length ? { storage } : {}),
                // Omitted unless chosen or known, so a replace never clears protection it couldn't see.
                ...(session.signInReady && (signIn !== undefined || existing)
                  ? { requireSignIn }
                  : {}),
              });
              onDone(trimmedName);
            },
            `Deployed ${trimmedName}.`,
            { silentErrorToast: true },
          );
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted">
            Runs a public image from a registry. To deploy a project from source, use p0code.
          </p>
          {canQuickFill ? (
            <Button
              variant="ghost"
              small
              onClick={() => {
                setName("whoami");
                setImage("traefik/whoami:latest");
                clearFailure();
              }}
            >
              <Sparkles className="size-3.5" />
              Fill sample app (whoami)
            </Button>
          ) : null}
        </div>
        <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
        {existing ? (
          <Note tone="warn" title={`${existing.name} already exists — deploying replaces it`}>
            Keeps its current subdomain ({existing.subdomain}.{session.baseDomain}) and sign-in
            setting unless changed below. Leave environment variables blank to keep existing ones.
          </Note>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" hint="Lowercase letters, digits and dashes." error={nameError}>
            <input
              data-autofocus
              name="name"
              className={inputClass}
              required
              maxLength={48}
              pattern="[a-z0-9][a-z0-9\-]*"
              placeholder="my-app"
              value={name}
              aria-invalid={nameError ? true : undefined}
              onChange={(event) => {
                setName(event.target.value.toLowerCase());
                if (failure) clearFailure();
              }}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Image" hint="From Docker Hub or any registry." error={imageError}>
            <input
              name="image"
              className={inputClass}
              required
              placeholder="traefik/whoami:latest"
              value={image}
              aria-invalid={imageError ? true : undefined}
              onChange={(event) => {
                setImage(event.target.value);
                if (failure) clearFailure();
              }}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Subdomain"
            error={subdomainError}
            hint={
              session.baseDomain
                ? `Will serve at https://${effectiveSubdomain || "name"}.${session.baseDomain}`
                : "Set a base domain on the server to publish over HTTPS."
            }
          >
            <input
              name="subdomain"
              className={inputClass}
              value={subdomain}
              aria-invalid={subdomainError ? true : undefined}
              onChange={(event) => {
                setSubdomain(event.target.value.toLowerCase());
                if (failure) clearFailure();
              }}
              placeholder={existing?.subdomain ?? (trimmedName || "Same as the name")}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Container port" hint="Auto-detected from EXPOSE or PORT when omitted.">
            <input
              name="port"
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(event) => setPort(event.target.value)}
              className={inputClass}
              placeholder="e.g. 3000"
            />
          </Field>
        </div>
        <Field
          label="Environment variables"
          hint={
            existing
              ? "Optional. Leave empty to keep current variables; entering lines replaces them."
              : "One KEY=value per line. You can paste an .env file."
          }
          error={envError}
        >
          <textarea
            name="env"
            rows={4}
            spellCheck={false}
            value={envText}
            onChange={(event) => {
              setEnvText(event.target.value);
              if (envError) setEnvError(undefined);
            }}
            placeholder={"DATABASE_URL=postgres://…\nNODE_ENV=production"}
            aria-invalid={envError ? true : undefined}
            className={`${inputClass} font-mono text-xs`}
          />
        </Field>
        {existing ? null : (
          <Field
            label="Storage folders"
            hint="Optional. Files anywhere else in the container are deleted on each deploy."
            error={storageError}
          >
            <input
              name="storage"
              className={`${inputClass} font-mono text-xs`}
              value={storageText}
              aria-invalid={storageError ? true : undefined}
              onChange={(event) => setStorageText(event.target.value)}
              placeholder="/data"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        )}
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
        {busy === "deploy" ? (
          <p className="text-xs text-muted">
            Pulling the image, starting the container, and waiting for it to answer HTTP (up to 60
            seconds)…
          </p>
        ) : null}
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose} disabled={busy === "deploy"}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={Boolean(nameError || imageError || subdomainError || storageError)}
            busy={busy === "deploy"}
          >
            {busy === "deploy" ? "Deploying…" : existing ? `Replace ${existing.name}` : "Deploy"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
