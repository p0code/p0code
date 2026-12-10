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
    throw new Error(message ?? response.statusText);
  }
  return data as T;
}

/** Fetches `path`, then again `every` ms after each answer, so slow requests never pile up. */
export function usePoll<T>(path: string, every = 5000) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>({ path });
  const [round, setRound] = useState(0);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const data = await api<T>(path);
        if (!stopped) setState({ path, data });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Keep showing the last good answer for this path.
        if (!stopped) {
          setState((last) => ({ ...(last.path === path ? last : { path }), error: message }));
        }
      }
      if (!stopped && every > 0) timer = window.setTimeout(load, every);
    };
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `round` restarts the poll.
  }, [path, every, round]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  const current = state.path === path ? state : undefined;
  return { data: current?.data, error: current?.error, reload };
}
