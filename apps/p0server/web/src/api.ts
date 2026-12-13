import { useCallback, useEffect, useState } from "react";

export const APPS = "/api/deploy/docker/apps";

export interface AppView {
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
  requireSignIn: boolean;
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
  env: Record<string, string>;
  history: { action: string; image: string; at: string }[];
}
export interface Logs {
  lines: string[];
  truncated: boolean;
}
/** A build of an uploaded project, then the deploy of what it built. */
export interface Build {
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

/** The HTTP status of a failed `api` call, when it got that far. */
export const errorStatus = (error: unknown): number | undefined =>
  error instanceof Error && "status" in error && typeof error.status === "number"
    ? error.status
    : undefined;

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
    const message = (data as { message?: string } | null)?.message;
    throw Object.assign(new Error(message ?? (response.statusText || `HTTP ${response.status}`)), {
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Fetches `path`, then again `every` ms after each answer, so slow requests never pile up.
 * `hurry` shortens the wait to 2 s while it holds for the last answer; pass a stable function.
 */
export function usePoll<T>(path: string, every = 5000, hurry?: (data: T) => boolean) {
  const [state, setState] = useState<{
    path: string;
    data?: T | undefined;
    error?: string | undefined;
    status?: number | undefined;
  }>({ path });
  const [round, setRound] = useState(0);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const load = async () => {
      let wait = every;
      try {
        const data = await api<T>(path);
        if (hurry?.(data)) wait = Math.min(every, 2000);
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
      }
      if (!stopped && every > 0) timer = window.setTimeout(load, wait);
    };
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `round` restarts the poll.
  }, [path, every, hurry, round]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  const current = state.path === path ? state : undefined;
  return {
    data: current?.data,
    error: current?.error,
    status: current?.status,
    loaded: current?.data !== undefined || current?.error !== undefined,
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
