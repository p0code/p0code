// @effect-diagnostics nodeBuiltinImport:off - Drives scripts/sandbox.sh against local fake docker and gh shims.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SANDBOX_SCRIPT = NodePath.resolve(import.meta.dirname, "sandbox.sh");

interface FakeCall {
  readonly bin: "docker" | "gh";
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
}

interface FakeContainer {
  readonly id: string;
  readonly name: string;
  readonly sandboxLabel?: string;
  readonly createAttempt?: string;
  readonly commit?: string;
  readonly state: string;
  readonly statusText?: string;
  readonly exitCode?: number;
  readonly oomKilled?: boolean;
  readonly restartCount?: number;
  readonly startedAt?: string;
  readonly logs?: string;
  readonly serverReady?: boolean;
  readonly relayStatusJson?: string;
  readonly unlinkFails?: boolean;
  readonly unlinkError?: string;
}

interface FakeDockerState {
  readonly containers?: ReadonlyArray<FakeContainer>;
  readonly inspectError?: string;
  readonly createReadyFails?: boolean;
  readonly createStartFails?: boolean;
  readonly createExitsAfterCreating?: boolean;
  readonly createLogsFails?: boolean;
  readonly createLogs?: string;
}

interface Harness {
  readonly root: string;
  readonly run: (
    args: ReadonlyArray<string>,
    options?: { readonly stdin?: string },
  ) => Promise<{
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly readCalls: () => Promise<ReadonlyArray<FakeCall>>;
  readonly readContainers: () => Promise<ReadonlyArray<FakeContainer>>;
  readonly cleanup: () => Promise<void>;
}

const FAKE_DOCKER_BODY = `
import * as fs from "node:fs";

const [stateFile, logFile, ...args] = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(logFile, JSON.stringify({ bin: "docker", args, stdin }) + "\\n");

const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const containers = state.containers ?? [];

let idx = 0;
if (args[idx] === "--context") {
  idx += 2;
}
const sub = args[idx];
const rest = args.slice(idx + 1);

const findContainer = (ref) => containers.find((c) => c.id === ref || c.name === ref);

if (sub === "ps") {
  const rows = containers
    .filter((c) => c.sandboxLabel === "1")
    .map((c) => [c.name, c.state, c.statusText ?? "Up 5 minutes", c.commit ?? ""].join("|"));
  if (rows.length > 0) process.stdout.write(rows.join("\\n") + "\\n");
  process.exit(0);
}

if (sub === "inspect") {
  if (state.inspectError) {
    process.stderr.write(state.inspectError + "\\n");
    process.exit(1);
  }
  const formatIdx = rest.indexOf("--format");
  const format = formatIdx >= 0 ? rest[formatIdx + 1] : "";
  const target = rest[rest.length - 1];
  const container = findContainer(target);
  if (!container) {
    process.stderr.write("Error response from daemon: No such container: " + target + "\\n");
    process.exit(1);
  }
  if (format.includes('index .Config.Labels "dev.p0code.create-attempt"')) {
    process.stdout.write(
      [container.sandboxLabel ?? "", container.createAttempt ?? "", container.id].join("|") + "\\n",
    );
    process.exit(0);
  }
  if (format.includes('index .Config.Labels "dev.p0code.sandbox"')) {
    if (container.sandboxLabel === "1") process.stdout.write(container.id + "\\n");
    process.exit(0);
  }
  if (format === "{{.State.Status}}") {
    process.stdout.write(container.state + "\\n");
    process.exit(0);
  }
  if (format.includes("{{.State.ExitCode}}")) {
    process.stdout.write(
      [
        container.state,
        String(container.exitCode ?? 0),
        String(container.oomKilled ?? false),
        String(container.restartCount ?? 0),
        container.startedAt ?? "0001-01-01T00:00:00Z",
        container.commit ?? "",
      ].join("|") + "\\n",
    );
    process.exit(0);
  }
  process.stdout.write(container.id + "\\n");
  process.exit(0);
}

if (sub === "create") {
  const nameIdx = rest.indexOf("--name");
  const name = nameIdx >= 0 ? rest[nameIdx + 1] : "p0-sandbox-new";
  if (containers.some((c) => c.name === name)) {
    process.stderr.write(
      'Error response from daemon: Conflict. The container name "/' +
        name +
        '" is already in use\\n',
    );
    process.exit(125);
  }
  const commitArg = rest.find((a) => a.startsWith("dev.p0code.commit="));
  const commit = commitArg ? commitArg.slice("dev.p0code.commit=".length) : "";
  const attemptArg = rest.find((a) => a.startsWith("dev.p0code.create-attempt="));
  const createAttempt = attemptArg ? attemptArg.slice("dev.p0code.create-attempt=".length) : "";
  const created = {
    id: "cid-created-1234",
    name,
    sandboxLabel: "1",
    createAttempt,
    commit,
    state: "created",
    serverReady: !state.createReadyFails,
    logs: state.createLogs ?? "",
  };
  state.containers = [...containers, created];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (state.createExitsAfterCreating) {
    process.stderr.write("Error response from daemon: connection reset while starting container\\n");
    process.exit(125);
  }
  process.stdout.write(created.id + "\\n");
  process.exit(0);
}

if (sub === "logs") {
  const target = rest[rest.length - 1];
  const container = findContainer(target);
  if (!container) {
    process.stderr.write("Error response from daemon: No such container: " + target + "\\n");
    process.exit(1);
  }
  if (state.createLogsFails && container.id === "cid-created-1234") {
    process.stderr.write("Error response from daemon: container logs unavailable\\n");
    process.exit(1);
  }
  process.stdout.write(container.logs ?? "server listening on 127.0.0.1:3773\\n");
  process.exit(0);
}

if (sub === "exec") {
  let pos = 0;
  while (pos < rest.length && rest[pos].startsWith("-")) {
    if (rest[pos] === "-w") pos += 2;
    else pos += 1;
  }
  const target = rest[pos];
  const cmd = rest.slice(pos + 1);
  const container = findContainer(target);
  if (!container || container.state !== "running") {
    process.stderr.write("Error response from daemon: Container is not running\\n");
    process.exit(1);
  }
  if (cmd[0] === "curl") {
    process.exit(container.serverReady === false ? 7 : 0);
  }
  if (cmd[0] === "sh" && cmd[1] === "-ec" && cmd[2]?.includes("/.well-known/t3/environment")) {
    process.exit(container.serverReady === false ? 1 : 0);
  }
  if (cmd[0] === "/home/node/.local/bin/p0" && cmd[1] === "relay" && cmd[2] === "status") {
    process.stdout.write(
      (container.relayStatusJson ??
        JSON.stringify(
          {
            linked: true,
            connected: true,
            publicOrigin: "https://demo.relay.example.com",
            certificate: "ready",
          },
          null,
          2,
        )) + "\\n",
    );
    process.exit(0);
  }
  if (cmd[0] === "/home/node/.local/bin/p0" && cmd[1] === "relay" && cmd[2] === "unlink") {
    if (container.unlinkFails) {
      process.stderr.write((container.unlinkError ?? "unlink failed") + "\\n");
      process.exit(1);
    }
    process.stdout.write("Relay unlinked.\\n");
    process.exit(0);
  }
  if (cmd[0] === "/home/node/.local/bin/p0" && cmd[1] === "relay" && cmd[2] === "link") {
    if (!stdin.trim()) {
      process.stderr.write("Enrollment token is empty.\\n");
      process.exit(1);
    }
    process.stdout.write("https://demo.relay.example.com\\n");
    process.exit(0);
  }
  if (cmd[0] === "tar") {
    process.stdout.write("FAKE-TAR-STREAM");
    process.exit(0);
  }
  process.exit(0);
}

if (sub === "start") {
  const target = rest[rest.length - 1];
  const container = findContainer(target);
  if (!container) {
    process.stderr.write("Error response from daemon: No such container: " + target + "\\n");
    process.exit(1);
  }
  if (state.createStartFails && container.id === "cid-created-1234") {
    process.stderr.write("Error response from daemon: OCI runtime create failed\\n");
    process.exit(125);
  }
  state.containers = containers.map((c) =>
    c.id === container.id ? { ...c, state: "running" } : c,
  );
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write(container.id + "\\n");
  process.exit(0);
}

if (sub === "rm") {
  const target = rest[rest.length - 1];
  state.containers = containers.filter((c) => c.id !== target && c.name !== target);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}

if (sub === "stop" || sub === "update") {
  process.exit(0);
}

process.stderr.write("unexpected docker subcommand: " + sub + "\\n");
process.exit(1);
`;

const FAKE_GH_BODY = `
import * as fs from "node:fs";

const [logFile, ...args] = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(logFile, JSON.stringify({ bin: "gh", args, stdin }) + "\\n");
process.stdout.write("p0-sandbox-remote|running|Up 2 minutes|abcdef1234567890\\n");
`;

async function createHarness(initialState: FakeDockerState): Promise<Harness> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-sandbox-test-"));
  const binDir = NodePath.join(root, "bin");
  await NodeFSP.mkdir(binDir, { recursive: true });
  const stateFile = NodePath.join(root, "state.json");
  const logFile = NodePath.join(root, "calls.jsonl");
  await NodeFSP.writeFile(stateFile, JSON.stringify(initialState));
  await NodeFSP.writeFile(logFile, "");

  const dockerScript = NodePath.join(binDir, "docker.mjs");
  const ghScript = NodePath.join(binDir, "gh.mjs");
  await NodeFSP.writeFile(dockerScript, FAKE_DOCKER_BODY);
  await NodeFSP.writeFile(ghScript, FAKE_GH_BODY);

  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await NodeFSP.writeFile(
    NodePath.join(binDir, "docker"),
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(dockerScript)} ${shellQuote(stateFile)} ${shellQuote(logFile)} "$@"\n`,
    { mode: 0o755 },
  );
  await NodeFSP.writeFile(
    NodePath.join(binDir, "gh"),
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(ghScript)} ${shellQuote(logFile)} "$@"\n`,
    { mode: 0o755 },
  );

  const run: Harness["run"] = (args, options) =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn("bash", [SANDBOX_SCRIPT, ...args], {
        env: {
          ...process.env,
          PATH: `${binDir}${NodePath.delimiter}${process.env.PATH ?? ""}`,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      if (options?.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });

  const readCalls: Harness["readCalls"] = async () => {
    const raw = await NodeFSP.readFile(logFile, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as FakeCall);
  };

  const readContainers: Harness["readContainers"] = async () => {
    const raw = await NodeFSP.readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as FakeDockerState;
    return parsed.containers ?? [];
  };

  return {
    root,
    run,
    readCalls,
    readContainers,
    cleanup: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}

async function createCleanGitRepo(): Promise<string> {
  const repo = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-sandbox-repo-"));
  NodeChildProcess.execFileSync("git", ["init", "-q", repo]);
  await NodeFSP.writeFile(NodePath.join(repo, "README.md"), "hello\n");
  NodeChildProcess.execFileSync("git", ["-C", repo, "add", "."]);
  NodeChildProcess.execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "Initial",
  ]);
  return repo;
}

describe.skipIf(NodePath.sep === "\\")("scripts/sandbox.sh", () => {
  it("lists sandboxes on a context and formats empty state cleanly", async () => {
    const empty = await createHarness({ containers: [] });
    try {
      const res = await empty.run(["workers", "list"]);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("No p0code sandboxes on workers.");
    } finally {
      await empty.cleanup();
    }

    const populated = await createHarness({
      containers: [
        {
          id: "cid-1",
          name: "p0-sandbox-demo",
          sandboxLabel: "1",
          commit: "0123456789abcdef0123456789abcdef01234567",
          state: "running",
          statusText: "Up 12 minutes",
        },
        {
          id: "cid-2",
          name: "p0-sandbox-old",
          sandboxLabel: "1",
          state: "exited",
          statusText: "Exited (0) 2 hours ago",
        },
        {
          id: "cid-other",
          name: "unrelated-db",
          state: "running",
        },
      ],
    });
    try {
      const res = await populated.run(["workers", "list"]);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("NAME");
      expect(res.stdout).toContain("demo");
      expect(res.stdout).toContain("0123456789ab");
      expect(res.stdout).toContain("old");
      expect(res.stdout).toContain("Exited (0) 2 hours ago");
      expect(res.stdout).not.toContain("unrelated-db");

      const calls = await populated.readCalls();
      expect(calls[0]?.args).toContain("label=dev.p0code.sandbox=1");
    } finally {
      await populated.cleanup();
    }
  });

  it("reports container metadata, server health, and relay status in status", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-healthy",
          name: "p0-sandbox-demo",
          sandboxLabel: "1",
          commit: "deadbeef12345678",
          state: "running",
          startedAt: "2026-12-20T10:00:00Z",
          restartCount: 1,
          serverReady: true,
        },
        {
          id: "cid-unhealthy",
          name: "p0-sandbox-broken",
          sandboxLabel: "1",
          commit: "cafebabe87654321",
          state: "running",
          startedAt: "2026-12-20T10:05:00Z",
          serverReady: false,
        },
        {
          id: "cid-oom",
          name: "p0-sandbox-oom",
          sandboxLabel: "1",
          commit: "11223344",
          state: "exited",
          exitCode: 137,
          oomKilled: true,
          restartCount: 2,
          startedAt: "2026-12-20T09:00:00Z",
        },
      ],
    });
    try {
      const healthy = await harness.run(["workers", "status", "demo"]);
      expect(healthy.code, healthy.stderr).toBe(0);
      expect(healthy.stdout).toContain("p0-sandbox-demo: running");
      expect(healthy.stdout).toContain("commit: deadbeef12345678");
      expect(healthy.stdout).toContain("started: 2026-12-20T10:00:00Z");
      expect(healthy.stdout).toContain("restarts: 1");
      expect(healthy.stdout).toContain("server: ready");
      expect(healthy.stdout).toContain('"publicOrigin": "https://demo.relay.example.com"');

      const broken = await harness.run(["workers", "status", "broken"]);
      expect(broken.code, broken.stderr).toBe(0);
      expect(broken.stdout).toContain("p0-sandbox-broken: running");
      expect(broken.stdout).toContain("server: unavailable");
      expect(broken.stdout).not.toContain("publicOrigin");
      expect(broken.stderr).toContain("sandbox.sh workers logs broken");

      const oom = await harness.run(["workers", "status", "oom"]);
      expect(oom.code, oom.stderr).toBe(0);
      expect(oom.stdout).toContain("p0-sandbox-oom: exited");
      expect(oom.stdout).toContain("restarts: 2");
      expect(oom.stdout).toContain("exit: 137 (OOM killed)");
      expect(oom.stdout).toContain("sandbox.sh workers logs oom");
      expect(oom.stdout).toContain("sandbox.sh workers start oom");

      const calls = await harness.readCalls();
      expect(
        calls.some((call) =>
          call.args.includes("cid-broken") || call.args.includes("cid-unhealthy")
            ? call.args.includes("relay")
            : false,
        ),
      ).toBe(false);
      expect(
        calls.some((call) => call.args.includes("exec") && call.args.includes("cid-oom")),
      ).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("distinguishes missing containers, non-sandbox containers, and daemon errors", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-foreign",
          name: "p0-sandbox-foreign",
          state: "running",
        },
      ],
    });
    try {
      const missing = await harness.run(["workers", "status", "missing"]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("Sandbox 'missing' not found on workers.");

      const foreign = await harness.run(["workers", "remove", "foreign", "--yes"]);
      expect(foreign.code).toBe(1);
      expect(foreign.stderr).toContain("Container 'p0-sandbox-foreign' is not a p0code sandbox.");

      const calls = await harness.readCalls();
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
    } finally {
      await harness.cleanup();
    }

    const daemonDown = await createHarness({
      inspectError: "Cannot connect to the Docker daemon at ssh://worker.example.com",
    });
    try {
      const res = await daemonDown.run(["workers", "status", "demo"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("Cannot connect to the Docker daemon");
      expect(res.stderr).not.toContain("not a p0code sandbox");
    } finally {
      await daemonDown.cleanup();
    }
  });

  it("supports logs with default tail, custom --tail, and --follow while validating options", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-demo",
          name: "p0-sandbox-demo",
          sandboxLabel: "1",
          state: "exited",
          logs: "line-1\nline-2\n",
        },
      ],
    });
    try {
      const def = await harness.run(["workers", "logs", "demo"]);
      expect(def.code, def.stderr).toBe(0);
      expect(def.stdout).toContain("line-1");

      const custom = await harness.run(["workers", "logs", "demo", "--tail", "25", "--follow"]);
      expect(custom.code, custom.stderr).toBe(0);

      const allTail = await harness.run(["workers", "logs", "demo", "--tail=all"]);
      expect(allTail.code, allTail.stderr).toBe(0);

      const badTail = await harness.run(["workers", "logs", "demo", "--tail", "nope"]);
      expect(badTail.code).toBe(1);
      expect(badTail.stderr).toContain("Invalid --tail value: nope");

      const calls = await harness.readCalls();
      const logCalls = calls.filter((call) => call.args.includes("logs"));
      expect(logCalls.map((call) => call.args)).toEqual([
        ["--context", "workers", "logs", "--tail", "100", "cid-demo"],
        ["--context", "workers", "logs", "--tail", "25", "-f", "cid-demo"],
        ["--context", "workers", "logs", "--tail", "all", "cid-demo"],
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("unlinks running sandboxes and guides users when stopped", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-run",
          name: "p0-sandbox-run",
          sandboxLabel: "1",
          state: "running",
          serverReady: true,
        },
        {
          id: "cid-stop",
          name: "p0-sandbox-stop",
          sandboxLabel: "1",
          state: "exited",
        },
      ],
    });
    try {
      const ok = await harness.run(["workers", "unlink", "run"]);
      expect(ok.code, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("Relay unlinked.");

      const stopped = await harness.run(["workers", "unlink", "stop"]);
      expect(stopped.code).toBe(1);
      expect(stopped.stderr).toContain("Sandbox 'stop' is exited (not running).");
      expect(stopped.stderr).toContain("sandbox.sh workers start stop");
    } finally {
      await harness.cleanup();
    }
  });

  it("guards remove in non-interactive mode and cleans up relay, container, and volume with --yes", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-live",
          name: "p0-sandbox-live",
          sandboxLabel: "1",
          state: "running",
        },
        {
          id: "cid-stopped",
          name: "p0-sandbox-stopped",
          sandboxLabel: "1",
          state: "exited",
        },
      ],
    });
    try {
      const refused = await harness.run(["workers", "remove", "live"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("Refusing to remove 'p0-sandbox-live' without --yes");

      const callsAfterRefuse = await harness.readCalls();
      expect(callsAfterRefuse.some((call) => call.args.includes("rm"))).toBe(false);

      const removedLive = await harness.run(["workers", "remove", "live", "--yes"]);
      expect(removedLive.code, removedLive.stderr).toBe(0);
      expect(removedLive.stdout).toContain("Removed p0-sandbox-live and its anonymous volume.");

      const removedStopped = await harness.run(["workers", "remove", "stopped", "-y"]);
      expect(removedStopped.code, removedStopped.stderr).toBe(0);
      expect(removedStopped.stdout).toContain(
        "Removed p0-sandbox-stopped and its anonymous volume.",
      );

      const calls = await harness.readCalls();
      const liveActions = calls
        .filter((call) => call.args.includes("cid-live"))
        .map((call) => call.args.slice(2).join(" "));
      expect(liveActions).toEqual([
        "inspect --format {{.State.Status}} cid-live",
        "exec cid-live /home/node/.local/bin/p0 relay unlink",
        "stop --time 15 cid-live",
        "rm -fv cid-live",
      ]);

      const stoppedActions = calls
        .filter((call) => call.args.includes("cid-stopped"))
        .map((call) => call.args.slice(2).join(" "));
      expect(stoppedActions).toEqual([
        "inspect --format {{.State.Status}} cid-stopped",
        "rm -fv cid-stopped",
      ]);
      expect(await harness.readContainers()).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves container and volume when remove unlink fails and allows safe explicit --skip-unlink override", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-broken",
          name: "p0-sandbox-broken",
          sandboxLabel: "1",
          state: "running",
          unlinkFails: true,
          unlinkError: "relay daemon unreachable: ECONNREFUSED",
        },
        {
          id: "cid-foreign",
          name: "p0-sandbox-foreign",
          state: "running",
        },
      ],
    });
    try {
      const failed = await harness.run(["workers", "remove", "broken", "--yes"]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(
        "Failed to unlink relay for 'p0-sandbox-broken'; container and anonymous volume were preserved.",
      );
      expect(failed.stderr).toContain("relay daemon unreachable: ECONNREFUSED");
      expect(failed.stderr).toContain("sandbox.sh workers status broken");
      expect(failed.stderr).toContain("sandbox.sh workers logs broken");
      expect(failed.stderr).toContain("sandbox.sh workers export broken > broken.tar");
      expect(failed.stderr).toContain("sandbox.sh workers unlink broken");
      expect(failed.stderr).toContain("--skip-unlink");

      const callsAfterFail = await harness.readCalls();
      expect(
        callsAfterFail.some((call) => call.args.includes("stop") || call.args.includes("rm")),
      ).toBe(false);
      expect((await harness.readContainers()).map((c) => c.id)).toEqual([
        "cid-broken",
        "cid-foreign",
      ]);

      // --skip-unlink must never bypass confirmation or sandbox label checks.
      const refusedWithoutYes = await harness.run(["workers", "remove", "broken", "--skip-unlink"]);
      expect(refusedWithoutYes.code).toBe(1);
      expect(refusedWithoutYes.stderr).toContain(
        "Refusing to remove 'p0-sandbox-broken' without --yes",
      );

      const refusedForeign = await harness.run([
        "workers",
        "remove",
        "foreign",
        "--yes",
        "--skip-unlink",
      ]);
      expect(refusedForeign.code).toBe(1);
      expect(refusedForeign.stderr).toContain(
        "Container 'p0-sandbox-foreign' is not a p0code sandbox.",
      );

      const badFlag = await harness.run(["workers", "remove", "broken", "--yes", "--force"]);
      expect(badFlag.code).toBe(1);
      expect(badFlag.stderr).toContain("Usage:");

      const callsBeforeOverride = await harness.readCalls();
      expect(
        callsBeforeOverride.some((call) => call.args.includes("stop") || call.args.includes("rm")),
      ).toBe(false);

      // Explicit override skips unlink with a warning and removes only the target sandbox.
      const overridden = await harness.run(["workers", "remove", "broken", "--skip-unlink", "-y"]);
      expect(overridden.code, overridden.stderr).toBe(0);
      expect(overridden.stderr).toContain(
        "Skipping relay unlink for 'p0-sandbox-broken' (--skip-unlink).",
      );
      expect(overridden.stdout).toContain("Removed p0-sandbox-broken and its anonymous volume.");

      const calls = await harness.readCalls();
      const unlinkCalls = calls.filter((call) => call.args.includes("unlink"));
      expect(unlinkCalls).toHaveLength(1);
      const rmCalls = calls.filter((call) => call.args.includes("rm"));
      expect(rmCalls.map((call) => call.args)).toEqual([
        ["--context", "workers", "rm", "-fv", "cid-broken"],
      ]);
      expect((await harness.readContainers()).map((c) => c.id)).toEqual(["cid-foreign"]);
    } finally {
      await harness.cleanup();
    }
  });

  it("creates, starts, initializes, and preserves a healthy sandbox", async () => {
    const harness = await createHarness({ containers: [] });
    const repo = await createCleanGitRepo();
    try {
      const res = await harness.run(["workers", "create", "demo", repo]);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain(
        "Ready. Configure your provider with sandbox.sh workers shell demo",
      );

      const calls = await harness.readCalls();
      const createIndex = calls.findIndex((call) => call.args.includes("create"));
      const startIndex = calls.findIndex((call) => call.args.includes("start"));
      const updateIndex = calls.findIndex((call) => call.args.includes("update"));
      expect(createIndex).toBeGreaterThan(-1);
      expect(startIndex).toBeGreaterThan(createIndex);
      expect(updateIndex).toBeGreaterThan(startIndex);
      expect(calls[startIndex]?.args).toEqual([
        "--context",
        "workers",
        "start",
        "cid-created-1234",
      ]);
      expect(calls[updateIndex]?.args).toEqual([
        "--context",
        "workers",
        "update",
        "--restart",
        "unless-stopped",
        "cid-created-1234",
      ]);
      expect(calls.some((call) => call.args.includes("rm"))).toBe(false);

      const containers = await harness.readContainers();
      expect(containers).toHaveLength(1);
      expect(containers[0]?.id).toBe("cid-created-1234");
      expect(containers[0]?.state).toBe("running");
      expect(containers[0]?.createAttempt).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await NodeFSP.rm(repo, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it("prints container logs before cleaning up a failed create", async () => {
    const harness = await createHarness({
      containers: [],
      createReadyFails: true,
      createLogs: "fatal: p0 serve crashed during startup\n",
    });
    const repo = await createCleanGitRepo();
    try {
      // Dirty checkout must fail before touching Docker.
      await NodeFSP.writeFile(NodePath.join(repo, "untracked.txt"), "dirty\n");
      const dirty = await harness.run(["workers", "create", "demo", repo]);
      expect(dirty.code).toBe(1);
      expect(dirty.stderr).toContain("Commit or stash local changes");
      expect(await harness.readCalls()).toEqual([]);

      await NodeFSP.rm(NodePath.join(repo, "untracked.txt"));
      const failed = await harness.run(["workers", "create", "demo", repo]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("Recent container logs before cleanup:");
      expect(failed.stderr).toContain("fatal: p0 serve crashed during startup");

      const calls = await harness.readCalls();
      const logsIndex = calls.findIndex((call) => call.args.includes("logs"));
      const rmIndex = calls.findIndex((call) => call.args.includes("rm"));
      expect(logsIndex).toBeGreaterThan(-1);
      expect(rmIndex).toBeGreaterThan(logsIndex);
      expect(calls[rmIndex]?.args).toEqual([
        "--context",
        "workers",
        "rm",
        "-fv",
        "cid-created-1234",
      ]);
      expect(await harness.readContainers()).toEqual([]);
    } finally {
      await NodeFSP.rm(repo, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it("cleans up only this exact create attempt when container cannot start or create exits after creating", async () => {
    const repo = await createCleanGitRepo();
    try {
      // 1. Container created, then start fails: cleans up only the created container ID.
      const startFail = await createHarness({
        containers: [
          {
            id: "cid-other",
            name: "p0-sandbox-other",
            sandboxLabel: "1",
            state: "running",
          },
        ],
        createStartFails: true,
        createLogs: "",
      });
      try {
        const res = await startFail.run(["workers", "create", "demo", repo]);
        expect(res.code).toBe(125);
        expect(res.stderr).toContain("OCI runtime create failed");
        expect(res.stderr).not.toContain("Recent container logs before cleanup:");

        const calls = await startFail.readCalls();
        const rmCalls = calls.filter((call) => call.args.includes("rm"));
        expect(rmCalls.map((call) => call.args)).toEqual([
          ["--context", "workers", "rm", "-fv", "cid-created-1234"],
        ]);
        expect((await startFail.readContainers()).map((c) => c.id)).toEqual(["cid-other"]);
      } finally {
        await startFail.cleanup();
      }

      // 2. Create creates the container on daemon then exits non-zero without returning an ID:
      // cleanup resolves and removes ONLY the container matching this attempt's unique label.
      const partialCreate = await createHarness({
        containers: [
          {
            id: "cid-other",
            name: "p0-sandbox-other",
            sandboxLabel: "1",
            state: "running",
          },
        ],
        createExitsAfterCreating: true,
        createLogsFails: true,
      });
      try {
        const res = await partialCreate.run(["workers", "create", "demo", repo]);
        expect(res.code).toBe(125);
        expect(res.stderr).toContain("connection reset while starting container");
        expect(res.stderr).not.toContain("Recent container logs before cleanup:");

        const calls = await partialCreate.readCalls();
        const createCall = calls.find((call) => call.args.includes("create"));
        expect(createCall?.args.some((arg) => arg.startsWith("dev.p0code.create-attempt="))).toBe(
          true,
        );
        const rmCalls = calls.filter((call) => call.args.includes("rm"));
        expect(rmCalls.map((call) => call.args)).toEqual([
          ["--context", "workers", "rm", "-fv", "cid-created-1234"],
        ]);
        expect((await partialCreate.readContainers()).map((c) => c.id)).toEqual(["cid-other"]);
      } finally {
        await partialCreate.cleanup();
      }
    } finally {
      await NodeFSP.rm(repo, { recursive: true, force: true });
    }
  });

  it("never cleans up pre-existing sandboxes or foreign containers on create name conflict", async () => {
    const repo = await createCleanGitRepo();
    try {
      // Existing p0code sandbox with the same name and an older create-attempt label.
      const existingSandbox = await createHarness({
        containers: [
          {
            id: "cid-existing-sandbox",
            name: "p0-sandbox-demo",
            sandboxLabel: "1",
            createAttempt: "older-attempt-token-123456",
            state: "running",
          },
        ],
      });
      try {
        const res = await existingSandbox.run(["workers", "create", "demo", repo]);
        expect(res.code).toBe(125);
        expect(res.stderr).toContain('Conflict. The container name "/p0-sandbox-demo"');

        const calls = await existingSandbox.readCalls();
        expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
        expect(calls.some((call) => call.args.includes("logs"))).toBe(false);
        expect((await existingSandbox.readContainers()).map((c) => c.id)).toEqual([
          "cid-existing-sandbox",
        ]);
      } finally {
        await existingSandbox.cleanup();
      }

      // Existing non-sandbox container with the same name.
      const existingForeign = await createHarness({
        containers: [
          {
            id: "cid-foreign-box",
            name: "p0-sandbox-demo",
            state: "created",
          },
        ],
      });
      try {
        const res = await existingForeign.run(["workers", "create", "demo", repo]);
        expect(res.code).toBe(125);
        expect(res.stderr).toContain('Conflict. The container name "/p0-sandbox-demo"');

        const calls = await existingForeign.readCalls();
        expect(calls.some((call) => call.args.includes("rm"))).toBe(false);
        expect(calls.some((call) => call.args.includes("logs"))).toBe(false);
        expect((await existingForeign.readContainers()).map((c) => c.id)).toEqual([
          "cid-foreign-box",
        ]);
      } finally {
        await existingForeign.cleanup();
      }
    } finally {
      await NodeFSP.rm(repo, { recursive: true, force: true });
    }
  });

  it("validates link/export/arguments and routes codespace commands via gh", async () => {
    const harness = await createHarness({
      containers: [
        {
          id: "cid-demo",
          name: "p0-sandbox-demo",
          sandboxLabel: "1",
          state: "running",
          serverReady: true,
        },
        {
          id: "cid-stopped",
          name: "p0-sandbox-stopped",
          sandboxLabel: "1",
          state: "exited",
        },
      ],
    });
    try {
      const badAction = await harness.run(["workers", "bogus", "demo"]);
      expect(badAction.code).toBe(1);
      expect(badAction.stderr).toContain("Usage:");
      expect(await harness.readCalls()).toEqual([]);

      const extraExportArg = await harness.run(["workers", "export", "demo", "out.tar"]);
      expect(extraExportArg.code).toBe(1);
      expect(extraExportArg.stderr).toContain("Usage:");
      expect(await harness.readCalls()).toEqual([]);

      const badUrl = await harness.run(["workers", "link", "demo", "http://insecure.example.com"]);
      expect(badUrl.code).toBe(1);
      expect(badUrl.stderr).toContain("Usage:");
      expect(await harness.readCalls()).toEqual([]);

      const stoppedExport = await harness.run(["workers", "export", "stopped"]);
      expect(stoppedExport.code).toBe(1);
      expect(stoppedExport.stderr).toContain("Sandbox 'stopped' is exited (not running).");

      const linked = await harness.run(["workers", "link", "demo", "https://relay.example.com"], {
        stdin: "secret-enrollment-token\n",
      });
      expect(linked.code, linked.stderr).toBe(0);
      expect(linked.stdout).toContain("https://demo.relay.example.com");

      const badCodespace = await harness.run(["codespace:bad;id", "list"]);
      expect(badCodespace.code).toBe(1);
      expect(badCodespace.stderr).toContain("Supply a Codespace name.");

      const csList = await harness.run(["codespace:my-box-1", "list"]);
      expect(csList.code, csList.stderr).toBe(0);
      expect(csList.stdout).toContain("remote");
      expect(csList.stdout).toContain("abcdef123456");

      const calls = await harness.readCalls();
      const linkCall = calls.find((call) => call.args.includes("relay"));
      expect(linkCall?.args).toEqual([
        "--context",
        "workers",
        "exec",
        "-i",
        "cid-demo",
        "/home/node/.local/bin/p0",
        "relay",
        "link",
        "https://relay.example.com",
        "--token-stdin",
      ]);
      expect(linkCall?.args.join(" ")).not.toContain("secret-enrollment-token");
      expect(linkCall?.stdin).toBe("secret-enrollment-token\n");

      const ghCall = calls.find((call) => call.bin === "gh");
      expect(ghCall?.args.slice(0, 5)).toEqual(["codespace", "ssh", "-c", "my-box-1", "--"]);
      expect(ghCall?.args[5]).toBe("-T");
      expect(ghCall?.args[6]).toContain("docker ps -a --filter");
    } finally {
      await harness.cleanup();
    }
  });
});
