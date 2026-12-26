// Runs in the Node-native relay and in its root-owned systemd updater, neither with an Effect runtime.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off extendsNativeError:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

/**
 * The relay runs unprivileged, so it only drops a request naming a release. A root-owned systemd
 * unit picks it up and runs the installer that shipped with the installed relay. A request never
 * carries a URL, path or argument.
 */
export interface RelayUpdateAttempt {
  id: string;
  state: "pending" | "running" | "done" | "failed";
  target: string;
  error?: string;
}
export interface RelayUpdaterPaths {
  /** Writable by the relay: untrusted when root reads it. */
  dataDir: string;
  /** Writable by root only. */
  statusDir: string;
  appDir: string;
  unitDir: string;
}
export const INSTALLED_PATHS: RelayUpdaterPaths = {
  dataDir: "/var/lib/p0code-relay",
  statusDir: "/var/lib/p0code-relay-updater",
  appDir: "/opt/p0code-relay",
  unitDir: "/etc/systemd/system",
};
/** Inside the official image. docs/relay/compose-updater.sh owns the other end of the mounts. */
export const COMPOSE_PATHS = {
  dataDir: "/updater/requests",
  statusDir: "/updater/status",
  appDir: "/app",
};
const REQUEST = "update-request.json";
const STATUS = "status.json";
const UPDATE_FILE_LIMIT = 16 * 1024;
const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/;
const JOURNAL = "Check journalctl -u p0code-relay-update on the relay host.";

export class RelayUpdateRefusedError extends Error {
  readonly status: 400 | 409 | 501;
  constructor(status: 400 | 409 | 501, message: string) {
    super(message);
    this.status = status;
  }
}

export function isRelease(version: string): boolean {
  return version.length <= 128 && RELEASE.test(version);
}

/** Semver precedence of two versions that passed `isRelease`. */
export function compareReleases(left: string, right: string): number {
  const [a, b] = [RELEASE.exec(left), RELEASE.exec(right)];
  if (!a || !b) throw new Error("Not a release version");
  const numeric = (x: string, y: string): number => {
    const [m, n] = [BigInt(x), BigInt(y)];
    return m < n ? -1 : m > n ? 1 : 0;
  };
  for (const index of [1, 2, 3]) {
    const order = numeric(a[index]!, b[index]!);
    if (order) return order;
  }
  if (a[4] === b[4]) return 0;
  if (a[4] === undefined) return 1;
  if (b[4] === undefined) return -1;
  const [x, y] = [a[4].split("."), b[4].split(".")];
  for (let index = 0; index < Math.min(x.length, y.length); index++) {
    const [p, q] = [x[index]!, y[index]!];
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    const order = pn && qn ? numeric(p, q) : pn !== qn ? (pn ? -1 : 1) : p < q ? -1 : p > q ? 1 : 0;
    if (order) return order;
  }
  return Math.sign(x.length - y.length);
}

/** The release in this relay's folder, or undefined for a branch build, which has no order. */
export function installedRelease(appDir: string): string | undefined {
  try {
    const version = NodeFS.readFileSync(NodePath.join(appDir, "VERSION"), "utf8").trim();
    return isRelease(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Refuses symlinks and FIFOs: root reads the request from a folder the relay can write. */
function readJson(path: string): unknown {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const file = NodeFS.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const info = NodeFS.fstatSync(file);
    if (!info.isFile() || info.size > UPDATE_FILE_LIMIT) throw new Error("Invalid updater file");
    const buffer = Buffer.alloc(UPDATE_FILE_LIMIT);
    return JSON.parse(
      buffer.toString("utf8", 0, NodeFS.readSync(file, buffer, 0, buffer.length, 0)),
    );
  } finally {
    NodeFS.closeSync(file);
  }
}
/** Undefined when there is no request; throws when there is one that cannot be trusted. */
function readRequest(paths: RelayUpdaterPaths): { id: string; version: string } | undefined {
  let value: unknown;
  try {
    value = readJson(NodePath.join(paths.dataDir, REQUEST));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(value.id) ||
    !("version" in value) ||
    typeof value.version !== "string" ||
    !isRelease(value.version)
  )
    throw new Error("Invalid update request");
  return { id: value.id, version: value.version };
}
function readStatus(paths: RelayUpdaterPaths): RelayUpdateAttempt | undefined {
  try {
    const value = readJson(NodePath.join(paths.statusDir, STATUS)) as RelayUpdateAttempt;
    return typeof value.id === "string" && typeof value.target === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}
function writeStatus(paths: RelayUpdaterPaths, status: RelayUpdateAttempt): void {
  const path = NodePath.join(paths.statusDir, STATUS);
  NodeFS.writeFileSync(`${path}.new`, JSON.stringify(status), { mode: 0o644, flush: true });
  NodeFS.renameSync(`${path}.new`, path);
}
/** The path unit starts the updater again for as long as a request exists. */
function clearRequest(paths: RelayUpdaterPaths): void {
  const path = NodePath.join(paths.dataDir, REQUEST);
  try {
    NodeFS.unlinkSync(path);
  } catch (error) {
    if (isMissing(error)) return;
    // Something other than a file: move it aside without following or deleting into it.
    NodeFS.renameSync(path, NodePath.join(paths.dataDir, `.rejected-${NodeCrypto.randomUUID()}`));
  }
}

async function updaterUnitActive(): Promise<boolean> {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/systemctl",
    ["show", "p0code-relay-update.path", "--property=ActiveState"],
    { timeout: 2000 },
  );
  return stdout.trim() === "ActiveState=active";
}

/** The relay's side: reports whether updates are set up here, and files requests. */
export class RelayUpdater {
  /** What the last `refresh` found, for callers that cannot wait. */
  canUpdate = false;
  readonly version: string | undefined;
  protected readonly logs: string = JOURNAL;
  private readonly paths: RelayUpdaterPaths;
  private readonly unitActive: () => Promise<boolean>;
  constructor(
    version: string | undefined,
    paths: RelayUpdaterPaths = INSTALLED_PATHS,
    unitActive: () => Promise<boolean> = updaterUnitActive,
  ) {
    this.version = version;
    this.paths = paths;
    this.unitActive = unitActive;
  }
  async refresh(): Promise<boolean> {
    const { unitDir, appDir, statusDir } = this.paths;
    const installed =
      this.version !== undefined &&
      [
        NodePath.join(unitDir, "p0code-relay-update.path"),
        NodePath.join(unitDir, "p0code-relay-update.service"),
        NodePath.join(appDir, "install-debian.sh"),
        statusDir,
      ].every((path) => NodeFS.existsSync(path));
    this.canUpdate = installed && (await this.unitActive().catch(() => false));
    return this.canUpdate;
  }
  status(): RelayUpdateAttempt | undefined {
    const status = readStatus(this.paths);
    let request: ReturnType<typeof readRequest>;
    try {
      request = readRequest(this.paths);
    } catch {
      return status;
    }
    if (request && status?.id !== request.id)
      return { id: request.id, state: "pending", target: request.version };
    if (!request && status?.state === "running")
      return { ...status, state: "failed", error: `The updater stopped early. ${this.logs}` };
    return status;
  }
  async request(version: string): Promise<RelayUpdateAttempt> {
    if (!isRelease(version))
      throw new RelayUpdateRefusedError(400, "Not a p0code release version.");
    if (!(await this.refresh()) || this.version === undefined)
      throw new RelayUpdateRefusedError(501, "Updates from p0code are not set up on this relay.");
    if (compareReleases(version, this.version) <= 0)
      throw new RelayUpdateRefusedError(409, `This relay already runs ${this.version}.`);
    const id = NodeCrypto.randomUUID();
    const draft = NodePath.join(this.paths.dataDir, `.update-request-${id}`);
    NodeFS.writeFileSync(draft, JSON.stringify({ id, version }), { mode: 0o600, flush: true });
    try {
      // A link publishes the finished file and never replaces a request already waiting.
      NodeFS.linkSync(draft, NodePath.join(this.paths.dataDir, REQUEST));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        throw new RelayUpdateRefusedError(409, "An update is already running on this relay.");
      throw error;
    } finally {
      NodeFS.unlinkSync(draft);
    }
    return { id, state: "pending", target: version };
  }
}

/** The same protocol in Docker Compose, where a root-owned helper on the host does the update. */
export class ComposeRelayUpdater extends RelayUpdater {
  protected override readonly logs =
    "Check journalctl -u p0code-relay-compose-update on the relay host.";
  private readonly marker: string;
  constructor(
    version: string | undefined,
    paths: Omit<RelayUpdaterPaths, "unitDir"> = COMPOSE_PATHS,
  ) {
    super(version, { ...paths, unitDir: "" });
    this.marker = NodePath.join(paths.statusDir, "enabled");
  }
  /** The container cannot see systemd, so the helper leaves a marker in its read-only mount. */
  override async refresh(): Promise<boolean> {
    this.canUpdate = this.version !== undefined && NodeFS.existsSync(this.marker);
    return this.canUpdate;
  }
}

/** The root side. Checks the request again, since anything running as the relay could write it. */
export async function applyRelayUpdate(
  paths: RelayUpdaterPaths,
  install: (version: string) => Promise<void>,
): Promise<void> {
  try {
    let request: ReturnType<typeof readRequest>;
    try {
      request = readRequest(paths);
    } catch {
      writeStatus(paths, { id: "", state: "failed", target: "", error: "Invalid update request." });
      return;
    }
    if (!request) return;
    const attempt = { id: request.id, target: request.version };
    const installed = installedRelease(paths.appDir);
    if (installed === undefined || compareReleases(request.version, installed) <= 0) {
      writeStatus(paths, {
        ...attempt,
        state: "failed",
        error: `${request.version} is not newer than the installed relay.`,
      });
      return;
    }
    writeStatus(paths, { ...attempt, state: "running" });
    try {
      await install(request.version);
      if (installedRelease(paths.appDir) !== request.version)
        throw new Error("The installer left another version in place");
      writeStatus(paths, { ...attempt, state: "done" });
    } catch {
      writeStatus(paths, {
        ...attempt,
        state: "failed",
        error: `The installer failed. ${JOURNAL}`,
      });
    }
  } finally {
    clearRequest(paths);
  }
}

/** ExecStopPost: settles an update whose process was killed or timed out. */
export function finishRelayUpdate(
  paths: RelayUpdaterPaths,
  serviceResult: string | undefined,
): void {
  if (serviceResult === "success") return;
  const status = readStatus(paths);
  let request: ReturnType<typeof readRequest>;
  try {
    request = readRequest(paths);
  } catch {}
  const id = request?.id ?? status?.id ?? "";
  if (status?.id !== id || status.state !== "failed")
    writeStatus(paths, {
      id,
      state: "failed",
      target: request?.version ?? status?.target ?? "",
      error: `The update was interrupted. ${JOURNAL}`,
    });
  clearRequest(paths);
}
