import { useCallback, useEffect, useState } from "react";

export const APPS = "/api/deploy/docker/apps";

export interface AppView {
  oomKilled?: boolean;
  name: string;
  containerId: string;
  image: string;
  state: string;
  health: string;
  restartCount: number;
  deployedAt: string;
  port: number | null;
  localUrl: string | null;
  canRollback: boolean;
  subdomain: string;
  url: string;
  domains?: string[];
  cloudflareOnly?: boolean;
  requireSignIn: boolean;
}
export interface DomainCheck {
  domain: string;
  ready: boolean;
  status: string;
  proxied: boolean;
  addresses: string[];
  message: string;
}
export interface DomainChecks {
  target: string;
  cloudflareOnly: boolean;
  domains: DomainCheck[];
}
export interface PortRequest {
  id: string;
  app: string;
  action: "open" | "close";
  hostPort: number;
  containerPort: number;
  reason: string;
  requestedBy: string;
  status: "pending" | "applied" | "denied" | "failed" | "expired" | "cancelled";
  decidedBy?: string;
  error?: string;
  createdAt: string;
  expiresAt: string;
}
export interface PortsView {
  open: { hostPort: number; containerPort: number; protocol: "tcp"; address: string }[];
  requests: PortRequest[];
}
export interface PortGrantToken {
  id: string;
  label: string;
  trusted: boolean;
}
export interface AppList {
  engine: { available: boolean; version: string | null; message: string | null };
  apps: AppView[];
}
export interface AppStatus {
  healthChecks?: { exitCode: number; output: string; at: string }[];
  app: AppView;
  usage: {
    cpuPercent: number;
    memoryBytes: number;
    memoryLimitBytes: number;
    networkRxBytes: number;
    networkTxBytes: number;
    pids: number;
  } | null;
  exitCode: number | null;
  error: string | null;
}
export interface AppDetail {
  /** The linked database, or "" for none. */
  database: string;
  env: Record<string, string>;
  storage: { path: string; volume: string }[];
  history: { action: string; image: string; at: string }[];
}
export type DatabaseEngine = "postgres" | "mysql";
export interface DatabaseView {
  name: string;
  engine: DatabaseEngine;
  kind: "managed" | "external";
  /** `external` means p0server never tests the connection. */
  state: "running" | "starting" | "unhealthy" | "stopped" | "missing" | "unknown" | "external";
  approvedApps: string[];
  linkedApps: string[];
}
export const DATABASES = "/api/portal/databases";
export interface Logs {
  lines: string[];
  truncated: boolean;
}
/** A build of an uploaded project, then the deploy of what it built. */
export interface Build {
  failedStage?: "queued" | "building" | "deploying";
  httpsUnverified?: boolean;
  image: string;
  name: string;
  state: "queued" | "building" | "deploying" | "ready" | "failed";
  output: string;
  error?: string;
  url?: string;
  at: string;
  updatedAt?: string;
  truncated?: boolean;
}
export const BUILDS = "/api/portal/builds";
export const buildRunning = (build: Build) =>
  build.state === "queued" || build.state === "building" || build.state === "deploying";

export interface Sample {
  at: string;
  cpu: number;
  memory: number;
  rx: number;
  tx: number;
}
export interface System {
  host: {
    hostname: string;
    cores: number;
    uptimeSeconds: number;
    load: [number, number, number];
    memoryTotal: number;
    diskTotal: number;
    diskUsed: number;
  };
  samples: Sample[];
}
export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  app: string;
  cpuPercent: number | null;
  memoryBytes: number | null;
}
export interface Site {
  host: string;
  https: boolean;
  serves: string[];
  owner: string;
  certificate: {
    valid: boolean;
    expires: string | null;
    issuer: string;
    message: string;
  } | null;
}
export interface Session {
  who: string;
  baseDomain: string;
  signInReady: boolean;
  mcpUrl: string;
}
export interface Provider {
  type: "" | "github" | "oidc";
  issuer: string;
  clientId: string;
  emails: string[] | null;
  domains: string[] | null;
  usernames: string[] | null;
  admins: { emails: string[] | null; usernames: string[] | null };
  redirectUri: string;
}

/** Structured error from a failed p0server HTTP response, preserving startup logs when present. */
export interface ApiError extends Error {
  readonly status: number;
  readonly output?: string;
  readonly reason?: string;
}

function createApiError(
  message: string,
  status: number,
  output?: string,
  reason?: string,
): ApiError {
  return Object.assign(new Error(message), {
    status,
    ...(output !== undefined ? { output } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
}

/** The HTTP status of a failed `api` call, when it got that far. */
export const errorStatus = (error: unknown): number | undefined =>
  error instanceof Error && "status" in error && typeof error.status === "number"
    ? error.status
    : undefined;

/** Container startup or health-check output returned by a failed deploy/action, if any. */
export const errorOutput = (error: unknown): string | undefined =>
  error instanceof Error && "output" in error && typeof error.output === "string" && error.output
    ? error.output
    : undefined;

function readErrorBody(data: unknown): {
  message?: string;
  output?: string;
  reason?: string;
} {
  if (!data || typeof data !== "object") return {};
  const record = data as Record<string, unknown>;
  const message = typeof record.message === "string" && record.message ? record.message : undefined;
  const output = typeof record.output === "string" && record.output ? record.output : undefined;
  const reason = typeof record.reason === "string" && record.reason ? record.reason : undefined;
  return {
    ...(message !== undefined ? { message } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** GET without a body, POST with one. A 401 returns the app to the sign-in page. */
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/auth/login") {
      window.dispatchEvent(new Event("signed-out"));
    }
    const parsed = readErrorBody(data);
    throw createApiError(
      parsed.message ?? (response.statusText || `HTTP ${response.status}`),
      response.status,
      parsed.output,
      parsed.reason,
    );
  }
  return data as T;
}

/**
 * Fetches `path`, then again `every` ms after each answer, so slow requests never pile up.
 * `hurry` shortens the wait to 2 s while it holds for the last answer; pass a stable function.
 * Set `paused` to freeze background refreshes while keeping the last loaded answer visible.
 */
export function usePoll<T>(
  path: string,
  every = 5000,
  hurry?: (data: T) => boolean,
  paused = false,
) {
  const [state, setState] = useState<{
    path: string;
    data?: T | undefined;
    error?: string | undefined;
    status?: number | undefined;
  }>({ path });
  const [round, setRound] = useState(0);
  const [fetching, setFetching] = useState(false);

  useEffect(() => {
    if (paused) return;
    let stopped = false;
    let timer: number | undefined;
    // Keep the faster interval across temporary disconnects (e.g. a panel restart).
    let wait = every;
    const load = async () => {
      setFetching(true);
      try {
        const data = await api<T>(path);
        wait = hurry?.(data) ? Math.min(every, 2000) : every;
        if (!stopped) setState({ path, data });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = errorStatus(error);
        // Keep showing the last good answer for this path.
        if (!stopped) {
          setState((last) => ({
            ...(last.path === path ? last : { path }),
            error: message,
            status,
          }));
        }
      } finally {
        if (!stopped) setFetching(false);
      }
      if (!stopped && every > 0) timer = window.setTimeout(load, wait);
    };
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `round` restarts the poll.
  }, [path, every, hurry, paused, round]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  const current = state.path === path ? state : undefined;
  return {
    data: current?.data,
    error: current?.error,
    status: current?.status,
    loaded: current?.data !== undefined || current?.error !== undefined,
    fetching,
    reload,
  };
}

const anyRunning = (builds: Build[]) => builds.some(buildRunning);

/**
 * Recent builds, newest first, polled faster while one runs. Lists carry no output. Servers from
 * before build history answer 404, which reads as no builds.
 */
export function useBuilds(name?: string) {
  const poll = usePoll<Build[]>(
    name ? `${BUILDS}?name=${encodeURIComponent(name)}` : BUILDS,
    8000,
    anyRunning,
  );
  const missing = poll.status === 404;
  return {
    builds: missing ? [] : poll.data,
    error: missing ? undefined : poll.error,
    reload: poll.reload,
  };
}

const anyStarting = (databases: DatabaseView[]) =>
  databases.some((database) => database.state === "starting");

/** Every database, polled faster while one starts. */
export const useDatabases = () => usePoll<DatabaseView[]>(DATABASES, 8000, anyStarting);
