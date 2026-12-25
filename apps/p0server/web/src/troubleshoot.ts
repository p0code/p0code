import type { AppStatus, AppView, Build } from "./api";
import { imageLabel, splitLogLine } from "./format";

/** Exit codes of a process ended by `docker stop` (SIGTERM, then SIGKILL), not by a crash. */
export const STOP_SIGNALS = new Set([137, 143]);

/** Rewrites the server's terse errors into something a person can act on. */
export function friendlyError(message: string): string {
  if (
    message === "Failed to fetch" ||
    message === "Load failed" ||
    message === "NetworkError when attempting to fetch resource."
  ) {
    return "Can't reach p0server. Check your connection; the page retries on its own.";
  }
  if (/Bad Gateway|Service Unavailable|Gateway Timeout/i.test(message)) {
    return "p0server isn't answering. It may be restarting; the page retries on its own.";
  }
  if (message === "invalid or expired code") {
    return "That pair code isn't valid or has expired. Generate a fresh one on the server with sudo -u p0server p0s pair.";
  }
  if (message === "too many pairing attempts") {
    return "Too many sign-in attempts. Wait a minute and try again.";
  }
  if (message === "invalid origin") {
    return "Open the panel at its configured HTTPS address to perform this action.";
  }
  if (message === "set base-domain before deploying") {
    return "Set a base domain first: run sudo -u p0server p0s config set base-domain apps.example.com.";
  }
  if (message === "caddy adapt failed") {
    return "Couldn't read Caddy's configuration. Check that Caddy is installed and running on the server.";
  }
  if (message === "docker pull failed") {
    return "Docker couldn't pull that image. Check the name and tag, and that the registry is reachable.";
  }
  if (
    /Cannot connect to the Docker daemon|docker: command not found|executable file not found/i.test(
      message,
    )
  ) {
    return "Docker isn't running on this server.";
  }
  if (message === "subdomain already in use") {
    return "Another app or the panel already uses that subdomain.";
  }
  if (message === "invalid app name or image source") {
    return "Check the app name (lowercase letters, digits, dashes) and Docker image reference.";
  }
  return message.charAt(0).toUpperCase() + message.slice(1);
}

export interface AppDiagnosis {
  tone: "bad" | "warn" | "info";
  title: string;
  summary: string;
  hints: string[];
  logExcerpt: string[];
  kind:
    | "out-of-memory"
    | "missing"
    | "crashing"
    | "crashed"
    | "unhealthy"
    | "restarted"
    | "docker-error"
    | "stopped"
    | "no-address";
}

function exitCodeHint(exitCode: number | null | undefined): string | undefined {
  if (!exitCode) return undefined;
  if (exitCode === 137) {
    return "Exit code 137 usually means the process ran out of memory (OOM killed) or received SIGKILL.";
  }
  if (exitCode === 126 || exitCode === 127) {
    return "Exit code 126/127 means the container's startup command wasn't found or isn't executable. Check your Dockerfile CMD/ENTRYPOINT.";
  }
  if (exitCode === 1 || exitCode === 2) {
    return "Check the logs for a startup error or a missing/invalid environment variable.";
  }
  return undefined;
}

/**
 * Turns Docker container state, health checks, exit codes and recent logs into a plain-language
 * diagnosis with concrete next steps.
 */
export function diagnoseApp(
  app: AppView,
  status: AppStatus,
  logs: string[] | undefined,
): AppDiagnosis | null {
  const logExcerpt = (logs ?? [])
    .map((line) => splitLogLine(line).text)
    .filter((line) => line.trim())
    .slice(-5);

  if (app.oomKilled && ["dead", "exited", "restarting"].includes(app.state)) {
    return {
      kind: "out-of-memory",
      tone: "bad",
      title: app.name + " ran out of memory",
      summary: "Docker reported that the operating system killed the app under memory pressure.",
      hints: [
        "Check available memory on the host and the container's memory limit.",
        "Review memory usage during startup and reduce worker count if needed.",
      ],
      logExcerpt,
    };
  }
  if (app.state === "dead") {
    return {
      kind: "missing",
      tone: "bad",
      title: `${app.name}'s container is gone`,
      summary: status.error ?? "Docker no longer has this container.",
      hints: ["Redeploy to recreate the container from the last image and environment variables."],
      logExcerpt: [],
    };
  }

  if (app.state === "restarting") {
    const hints = [
      "Often caused by a missing environment variable, a failing database connection, or a startup crash.",
    ];
    const codeHint = exitCodeHint(status.exitCode);
    if (codeHint) hints.unshift(codeHint);
    if (app.canRollback) {
      hints.push(
        "If this started right after a deploy, roll back to restore the previous version.",
      );
    }
    return {
      kind: "crashing",
      tone: "bad",
      title: `${app.name} keeps crashing`,
      summary:
        status.error ??
        `It has restarted ${app.restartCount === 1 ? "once" : `${app.restartCount} times`}.`,
      hints,
      logExcerpt,
    };
  }

  if (app.state === "exited" && !!status.exitCode && !STOP_SIGNALS.has(status.exitCode)) {
    const hints = [
      exitCodeHint(status.exitCode) ??
        "Check the logs below for a startup error or missing environment variable.",
    ];
    if (app.canRollback) {
      hints.push("Roll back to return to the last working deployment.");
    }
    return {
      kind: "crashed",
      tone: "bad",
      title: `${app.name} stopped with exit code ${status.exitCode}`,
      summary: status.error ?? "The container exited unexpectedly.",
      hints,
      logExcerpt,
    };
  }

  if (app.state === "running" && app.health === "unhealthy") {
    const hints = [
      "The container is running, but its Docker HEALTHCHECK command is failing.",
      "Verify the app listens on its configured port and that required services/env vars are reachable.",
    ];
    if (app.canRollback) {
      hints.push("You can roll back to the previous healthy version while investigating.");
    }
    return {
      kind: "unhealthy",
      tone: "bad",
      title: `${app.name} is failing its health check`,
      summary: status.error ?? "Docker's health check reports a problem.",
      hints,
      logExcerpt,
    };
  }

  if (status.error) {
    return {
      kind: "docker-error",
      tone: "bad",
      title: `Docker couldn't run ${app.name}`,
      summary: status.error,
      hints: ["Check the app logs and container settings, or try redeploying."],
      logExcerpt,
    };
  }

  if (app.state === "running" && app.restartCount > 0) {
    const times = app.restartCount === 1 ? "once" : `${app.restartCount} times`;
    return {
      kind: "restarted",
      tone: "warn",
      title: `${app.name} is running, but restarted ${times}`,
      summary:
        "It recovered for now, but unexpected restarts often point to memory limits or unhandled errors.",
      hints: [
        "Inspect the logs for earlier crashes or out-of-memory errors.",
        ...(app.canRollback
          ? ["Roll back if the instability started after the latest deploy."]
          : []),
      ],
      logExcerpt,
    };
  }

  if (app.state === "exited") {
    return {
      kind: "stopped",
      tone: "info",
      title: `${app.name} is stopped`,
      summary: `${app.url ? app.url.replace(/^https?:\/\//, "") : "Its address"} returns “App unavailable” (503) until you start it again.`,
      hints: [],
      logExcerpt: [],
    };
  }

  if (!app.url) {
    return {
      kind: "no-address",
      tone: "warn",
      title: "No public address configured",
      summary:
        "This server doesn't have a base domain set yet, so the app is only reachable locally on the server.",
      hints: [
        "Run sudo -u p0server p0s config set base-domain apps.example.com on the server to publish apps over HTTPS.",
      ],
      logExcerpt: [],
    };
  }

  return null;
}

/**
 * Builds a concise, diagnostic report without environment values, logs or command output suitable for
 * pasting into p0code or sharing when troubleshooting an app.
 */
export function buildDiagnosticsReport(
  app: AppView,
  status: AppStatus | undefined,
  latestBuild: Build | undefined,
): string {
  const image = imageLabel(app.image);
  const lines: string[] = [
    `p0server app diagnostics: ${app.name}`,
    `URL: ${app.url || "(no public address)"}`,
    `State: ${app.state} (health: ${app.health}, restarts: ${app.restartCount})`,
  ];
  if (status?.exitCode !== null && status?.exitCode !== undefined) {
    lines.push(`Exit code: ${status.exitCode}`);
  }
  if (app.oomKilled) lines.push("Docker reported an out-of-memory kill.");
  if (status?.error) lines.push("Docker reported an error. See app details.");
  lines.push(`Image: ${image.built ? `${image.text} (${app.image})` : app.image}`);
  if (app.port) lines.push(`Container port: ${app.port}`);
  lines.push(`Deployed at: ${app.deployedAt}`);

  if (latestBuild?.state === "failed") lines.push("Latest failed build at " + latestBuild.at);
  const check = status?.healthChecks?.[0];
  if (check) lines.push("Latest health check at " + check.at + ", exit " + check.exitCode);
  return lines.join("\n");
}

const ERROR_LINE =
  /\b(error|err|fatal|panic|exception|traceback|unhandled|econnrefused|enoent|eacces|oom|killed|failed|crit|emerg)\b|\s5\d\d\s/i;
const WARN_LINE = /\b(warn|warning|deprecated|retry|retrying|timeout|timed out)\b/i;

export function isErrorLogLine(text: string): boolean {
  return ERROR_LINE.test(text);
}

export function isWarnLogLine(text: string): boolean {
  return !ERROR_LINE.test(text) && WARN_LINE.test(text);
}

export interface LogRow {
  at: string | null;
  text: string;
  index: number;
}

export function filterLogRows(rows: LogRow[], query: string, errorsOnly: boolean): LogRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle && !errorsOnly) return rows;
  return rows.filter((row) => {
    if (errorsOnly && !isErrorLogLine(row.text)) return false;
    if (needle && !row.text.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/** Translates a Caddy / Go TLS check failure into concrete DNS or firewall guidance. */
export function describeCertificateProblem(message: string): string | undefined {
  if (!message) return undefined;
  const lower = message.toLowerCase();
  if (
    lower.includes("internal error") ||
    lower.includes("unrecognized name") ||
    lower.includes("no certificate")
  ) {
    return "Caddy doesn't have a valid certificate for this host yet. Verify DNS points to this server and ports 80/443 are open, then recheck in a moment.";
  }
  if (lower.includes("expired")) {
    return "The certificate has expired. Check that Caddy can reach Let's Encrypt on ports 80/443 to renew it.";
  }
  if (lower.includes("connection refused")) {
    return "Nothing answered on port 443 locally. Check that the Caddy service is running.";
  }
  if (lower.includes("timeout") || lower.includes("deadline exceeded")) {
    return "Timed out checking TLS locally. Caddy may still be obtaining the certificate — try rechecking in a few seconds.";
  }
  if (lower.includes("unknown authority") || lower.includes("self-signed")) {
    return "The certificate isn't signed by a public authority (for example, a staging or local CA).";
  }
  return undefined;
}

/** Concise hint for a failed build based on its error text. */
export function describeBuildFailure(error: string): string | undefined {
  const lower = error.toLowerCase();
  if (lower.includes("out-of-memory kill"))
    return "Check available host memory and the container memory limit before retrying.";
  if (lower.includes("did not become ready") || lower.includes("listening port")) {
    return "Make sure your app binds to 0.0.0.0 (not 127.0.0.1) on the port in EXPOSE or PORT, and responds to HTTP requests on /.";
  }
  if (lower.includes("out of disk space") || lower.includes("no space left")) {
    return "Review disk usage with docker system df and free space on the server before retrying.";
  }
  if (lower.includes("exited during startup")) {
    return "Scroll to the bottom of the build output for “Startup logs” — usually a missing environment variable or failing startup command.";
  }
  if (lower.includes("health check")) {
    return "The container started but failed its Dockerfile HEALTHCHECK. Check the Health check output at the bottom of the log.";
  }
  if (lower.includes("does not declare an http port")) {
    return "Add EXPOSE <port> to your Dockerfile, or set a PORT environment variable in the app's Environment tab.";
  }
  if (lower.includes("already runs") && lower.includes("deploy under another app name")) {
    return "An image-deployed app already uses this name. Deploy the project under a new name, or remove the existing image app first.";
  }
  return undefined;
}
