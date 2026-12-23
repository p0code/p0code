import { describe, expect, it } from "vite-plus/test";

import type { AppStatus, AppView, Build } from "./api";
import {
  buildDiagnosticsReport,
  describeBuildFailure,
  describeCertificateProblem,
  diagnoseApp,
  filterLogRows,
  friendlyError,
  isErrorLogLine,
  isWarnLogLine,
} from "./troubleshoot";

function makeApp(overrides: Partial<AppView> = {}): AppView {
  return {
    name: "web",
    containerId: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    image: "nginx:latest",
    state: "running",
    health: "none",
    restartCount: 0,
    deployedAt: "2026-12-20T10:00:00.000Z",
    port: 80,
    localUrl: "http://127.0.0.1:49152",
    canRollback: true,
    subdomain: "web",
    url: "https://web.apps.example.com",
    requireSignIn: false,
    ...overrides,
  };
}

function makeStatus(app: AppView, overrides: Partial<AppStatus> = {}): AppStatus {
  return {
    app,
    usage: null,
    exitCode: null,
    error: null,
    ...overrides,
  };
}

describe("troubleshooting helpers", () => {
  it("translates terse server errors into actionable copy", () => {
    expect(friendlyError("Failed to fetch")).toContain("Can't reach p0server");
    expect(friendlyError("invalid or expired code")).toContain("p0s pair");
    expect(friendlyError("set base-domain before deploying")).toContain("base-domain");
    expect(friendlyError("subdomain already in use")).toContain("already uses that subdomain");
    expect(friendlyError("Cannot connect to the Docker daemon")).toContain("Docker isn't running");
  });

  it("diagnoses crashing, OOM-crashed, unhealthy, restarted, stopped, dead and no-address states", () => {
    const healthy = makeApp();
    expect(diagnoseApp(healthy, makeStatus(healthy), [])).toBeNull();

    const crashing = makeApp({ state: "restarting", restartCount: 4 });
    const crashingDiag = diagnoseApp(crashing, makeStatus(crashing, { exitCode: 137 }), [
      "2026-12-20T10:00:01.000Z Killed",
    ]);
    expect(crashingDiag?.kind).toBe("crashing");
    expect(crashingDiag?.tone).toBe("bad");
    expect(crashingDiag?.hints.join(" ")).toContain("137");
    expect(crashingDiag?.logExcerpt).toEqual(["Killed"]);

    const crashedCmd = makeApp({ state: "exited" });
    const cmdDiag = diagnoseApp(crashedCmd, makeStatus(crashedCmd, { exitCode: 127 }), []);
    expect(cmdDiag?.kind).toBe("crashed");
    expect(cmdDiag?.hints.join(" ")).toContain("CMD/ENTRYPOINT");

    const stopped = makeApp({ state: "exited" });
    const stoppedDiag = diagnoseApp(stopped, makeStatus(stopped, { exitCode: 143 }), []);
    expect(stoppedDiag?.kind).toBe("stopped");
    expect(stoppedDiag?.tone).toBe("info");

    const restarted = makeApp({ state: "running", restartCount: 2 });
    const restartedDiag = diagnoseApp(restarted, makeStatus(restarted), []);
    expect(restartedDiag?.kind).toBe("restarted");
    expect(restartedDiag?.tone).toBe("warn");

    const dead = makeApp({ state: "dead" });
    expect(diagnoseApp(dead, makeStatus(dead), [])?.kind).toBe("missing");

    const unpublished = makeApp({ url: "" });
    expect(diagnoseApp(unpublished, makeStatus(unpublished), [])?.kind).toBe("no-address");
  });

  it("omits process output from diagnostics", () => {
    const app = makeApp({ state: "running", health: "unhealthy", restartCount: 1 });
    const status = makeStatus(app, {
      healthChecks: [
        {
          exitCode: 1,
          output: "curl: (7) Failed to connect to localhost port 3000",
          at: "2026-12-20T10:05:00.000Z",
        },
      ],
    });
    const build: Build = {
      image: "p0s-build/web:1734700000000000000",
      name: "web",
      state: "failed",
      output: "",
      error: "Deploy failed: timed out",
      at: "2026-12-20T10:04:00.000Z",
    };
    const report = buildDiagnosticsReport(app, status, build);
    expect(report).toContain("p0server app diagnostics: web");
    expect(report).toContain("State: running (health: unhealthy, restarts: 1)");
    expect(report).not.toContain("Failed to connect to localhost port 3000");
    expect(report).not.toContain("Deploy failed: timed out");
    expect(report).toContain("Latest health check");
  });

  it("detects error and warning log lines and filters rows", () => {
    const rows = [
      { index: 0, at: null, text: "Server started on :3000" },
      { index: 1, at: null, text: "WARN slow query 1200ms" },
      { index: 2, at: null, text: "Error: database connection failed" },
      { index: 3, at: null, text: "GET /api/items 500 12ms" },
    ];
    expect(isErrorLogLine(rows[2]!.text)).toBe(true);
    expect(isErrorLogLine(rows[3]!.text)).toBe(true);
    expect(isWarnLogLine(rows[1]!.text)).toBe(true);
    expect(isWarnLogLine(rows[2]!.text)).toBe(false);

    expect(filterLogRows(rows, "", true).map((r) => r.index)).toEqual([2, 3]);
    expect(filterLogRows(rows, "database", false).map((r) => r.index)).toEqual([2]);
    expect(filterLogRows(rows, "query", true)).toEqual([]);
  });

  it("explains common certificate and build failures", () => {
    expect(describeCertificateProblem("remote error: tls: internal error")).toContain(
      "ports 80/443",
    );
    expect(
      describeCertificateProblem("dial tcp 127.0.0.1:443: connect: connection refused"),
    ).toContain("Caddy");
    expect(describeBuildFailure("The new app did not become ready within 60 seconds")).toContain(
      "0.0.0.0",
    );
    expect(describeBuildFailure("The image does not declare an HTTP port")).toContain("EXPOSE");
  });
});

it("uses Docker evidence to distinguish memory kills from an ordinary stop", () => {
  const app = makeApp({ state: "exited", oomKilled: true });
  const status = makeStatus(app, { exitCode: 137, error: "private process arguments" });
  expect(diagnoseApp(app, status, [])?.kind).toBe("out-of-memory");
  const report = buildDiagnosticsReport(app, status, undefined);
  expect(report).toContain("out-of-memory");
  expect(report).not.toContain("private process arguments");
  expect(diagnoseApp({ ...app, oomKilled: false }, status, [])?.kind).not.toBe("out-of-memory");
  expect(
    describeBuildFailure("Deploy failed: Docker reported an out-of-memory kill during startup."),
  ).toContain("memory limit");
});
