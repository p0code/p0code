// @effect-diagnostics nodeBuiltinImport:off -- Tests inspect real files and WAL state independently of the host adapter.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, expect, it } from "vite-plus/test";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "@t3tools/shared/migrationManifest";
import {
  applyApprovedRestore,
  approveRestore,
  cancelRestore,
  createSnapshot,
  pendingRestore,
  stageRestore,
  verifySnapshot,
} from "./dataBackupFiles.ts";

const temporary: string[] = [];
afterEach(async () => {
  for (const directory of temporary.splice(0))
    await NodeFSP.rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0-backup-test-")),
  );
  temporary.push(root);
  const stateDir = NodePath.join(root, "userdata");
  const plugin = NodePath.join(stateDir, "plugins", "backup");
  await NodeFSP.mkdir(plugin, { recursive: true });
  const config = {
    baseDir: root,
    stateDir,
    dbPath: NodePath.join(stateDir, "statev2.sqlite"),
    attachmentsDir: NodePath.join(stateDir, "attachments"),
    settingsPath: NodePath.join(stateDir, "settings.json"),
    keybindingsConfigPath: NodePath.join(stateDir, "keybindings.json"),
  };
  await NodeFSP.mkdir(config.attachmentsDir);
  await NodeFSP.writeFile(NodePath.join(config.attachmentsDir, "image.png"), "attachment");
  await NodeFSP.writeFile(
    config.settingsPath,
    JSON.stringify({ path: NodePath.join(root, "userdata", "attachments") }),
  );
  await NodeFSP.writeFile(config.keybindingsConfigPath, "{}");
  await NodeFSP.mkdir(NodePath.join(stateDir, "secrets"));
  await NodeFSP.writeFile(NodePath.join(stateDir, "secrets", "token"), "must-not-leave");
  const db = new NodeSqlite.DatabaseSync(config.dbPath);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE effect_sql_migrations (migration_id INTEGER, name TEXT); CREATE TABLE chats (message TEXT); INSERT INTO chats VALUES ('committed in WAL');",
  );
  const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
  for (const [id, name] of migrationManifest) insert.run(id, name);
  const snapshot = async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(plugin, "snapshot-"));
    const manifest = await createSnapshot(config, directory, "source-environment", "test-build");
    return { directory, manifest };
  };
  return { root, config, plugin, db, snapshot };
}

it("snapshots committed WAL data with a complete hashed manifest and no secrets", async () => {
  const f = await fixture();
  try {
    const { directory, manifest } = await f.snapshot();
    expect(manifest.format).toBe(1);
    expect(manifest.migrationHead).toBe(BUILD_MIGRATION_HEAD);
    expect(manifest.files.map((file) => file.path)).toEqual([
      "attachments/image.png",
      "keybindings.json",
      "settings.json",
      "statev2.sqlite",
    ]);
    for (const file of manifest.files) {
      const bytes = await NodeFSP.readFile(NodePath.join(directory, file.path));
      expect(file.bytes).toBe(bytes.length);
      expect(file.sha256).toBe(NodeCrypto.createHash("sha256").update(bytes).digest("hex"));
    }
    const copy = new NodeSqlite.DatabaseSync(NodePath.join(directory, "statev2.sqlite"), {
      readOnly: true,
    });
    try {
      expect(copy.prepare("SELECT message FROM chats").get()?.message).toBe("committed in WAL");
    } finally {
      copy.close();
    }
    expect(await verifySnapshot(directory)).toEqual(manifest);
    expect(await NodeFSP.readdir(directory)).not.toContain("secrets");
  } finally {
    f.db.close();
  }
});

it("stages without changing live data, requires approval, and preserves replaced data", async () => {
  const f = await fixture();
  const { directory } = await f.snapshot();
  f.db.exec("INSERT INTO chats VALUES ('new live data')");
  f.db.close();
  const pending = await stageRestore(f.config, directory, f.plugin);
  expect(await pendingRestore(f.config)).toEqual(pending);
  await expect(NodeFSP.stat(directory)).rejects.toThrow();
  await applyApprovedRestore(f.config);
  let live = new NodeSqlite.DatabaseSync(f.config.dbPath, { readOnly: true });
  expect(live.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(2);
  live.close();
  await expect(approveRestore(f.config, "stale-id")).rejects.toThrow("changed");
  await approveRestore(f.config, pending.id);
  await applyApprovedRestore(f.config);
  live = new NodeSqlite.DatabaseSync(f.config.dbPath, { readOnly: true });
  expect(live.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(1);
  live.close();
  const replaced = (await NodeFSP.readdir(f.config.stateDir)).find((name) =>
    name.startsWith("restore-replaced-"),
  );
  expect(replaced).toBeDefined();
  const old = new NodeSqlite.DatabaseSync(
    NodePath.join(f.config.stateDir, replaced!, "statev2.sqlite"),
    {
      readOnly: true,
    },
  );
  try {
    expect(old.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(2);
  } finally {
    old.close();
  }
  expect(await pendingRestore(f.config)).toBeNull();
  expect(await NodeFSP.readFile(NodePath.join(f.config.stateDir, "secrets", "token"), "utf8")).toBe(
    "must-not-leave",
  );
});

it.each([false, true])(
  "keeps access that ended after the backup ended (current database unreadable: %s)",
  async (unreadable) => {
    const f = await fixture();
    f.db.exec(`
      CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, revoked_at TEXT);
      CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY, revoked_at TEXT, consumed_at TEXT);
      CREATE TABLE auth_connect_devices (proof_key_thumbprint TEXT PRIMARY KEY);
      CREATE TABLE public_tunnels (id TEXT PRIMARY KEY, status TEXT, slug TEXT, rid TEXT,
        expires_at INTEGER, link_secret_id TEXT, target_json TEXT, target_dev TEXT, target_ino TEXT);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT,
        archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_events (stream_id TEXT, application_event_version INTEGER,
        aggregate_kind TEXT, payload_json TEXT);
      CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, enabled INTEGER, webhook_token TEXT,
        webhook_secret TEXT);
      CREATE TABLE scheduled_task_webhook_deliveries (delivery_id TEXT PRIMARY KEY);
      INSERT INTO scheduled_tasks VALUES ('kept', 1, 'url', 'secret'), ('rotated', 1, 'url', NULL),
        ('deleted', 1, 'url', NULL), ('signed-later', 1, 'url', NULL), ('paused-later', 1, 'url', NULL),
        ('resumed-later', 0, 'url', NULL);
      INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json)
        SELECT value, json_object('guestShare', json_object('id', value, 'expiresAt', '2099-01-01T00:00:00.000Z',
          'guestName', NULL, 'messages', json_array('waiting')))
        FROM json_each('["kept","closed","redeemed","archived"]');
      INSERT INTO orchestration_events
        SELECT thread_id, 2, 'thread', payload_json FROM orchestration_v2_projection_threads;
      INSERT INTO auth_sessions VALUES ('kept', NULL), ('revoked-later', NULL), ('pruned-later', NULL);
      INSERT INTO auth_pairing_links VALUES ('used-later', NULL, NULL);
      INSERT INTO auth_connect_devices VALUES ('kept'), ('removed-later');
      INSERT INTO public_tunnels (id, status) VALUES ('kept', 'live'), ('closed-later', 'live'), ('rotated', 'live');
    `);
    const { directory } = await f.snapshot();
    f.db.exec(`
      UPDATE auth_sessions SET revoked_at = '2026-01-01' WHERE session_id = 'revoked-later';
      DELETE FROM auth_sessions WHERE session_id = 'pruned-later';
      UPDATE auth_pairing_links SET consumed_at = '2026-01-01';
      DELETE FROM auth_connect_devices WHERE proof_key_thumbprint = 'removed-later';
      UPDATE public_tunnels SET status = 'closed' WHERE id = 'closed-later';
      UPDATE public_tunnels SET link_secret_id = 'new' WHERE id = 'rotated';
      UPDATE scheduled_tasks SET webhook_token = 'new' WHERE task_id = 'rotated';
      DELETE FROM scheduled_tasks WHERE task_id = 'deleted';
      UPDATE scheduled_tasks SET webhook_secret = 'new' WHERE task_id = 'signed-later';
      UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = 'paused-later';
      UPDATE scheduled_tasks SET enabled = 1 WHERE task_id = 'resumed-later';
      UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = 'closed';
      UPDATE orchestration_v2_projection_threads SET archived_at = '2026-01-01' WHERE thread_id = 'archived';
      UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.guestShare.guestName', 'Guest') WHERE thread_id = 'redeemed';
    `);
    f.db.close();
    if (unreadable) await NodeFSP.writeFile(f.config.dbPath, "not a database");
    const pending = await stageRestore(f.config, directory, f.plugin);
    await approveRestore(f.config, pending.id);
    await applyApprovedRestore(f.config);
    const live = new NodeSqlite.DatabaseSync(f.config.dbPath, { readOnly: true });
    const ids = (query: string) =>
      live
        .prepare(query)
        .all()
        .map((row) => row.id);
    const kept = unreadable ? [] : ["kept"];
    try {
      expect(ids("SELECT session_id AS id FROM auth_sessions WHERE revoked_at IS NULL")).toEqual(
        kept,
      );
      expect(ids("SELECT id FROM auth_pairing_links WHERE revoked_at IS NULL")).toEqual([]);
      expect(ids("SELECT proof_key_thumbprint AS id FROM auth_connect_devices")).toEqual(kept);
      expect(ids("SELECT id FROM public_tunnels WHERE status = 'live'")).toEqual(kept);
      expect(
        ids("SELECT task_id AS id FROM scheduled_tasks WHERE webhook_token IS NOT NULL"),
      ).toEqual(unreadable ? [] : ["kept", "resumed-later"]);
      const stillOpen = "json_extract(payload_json, '$.guestShare.expiresAt') > '2098-01-01'";
      expect(
        ids(`SELECT thread_id AS id FROM orchestration_v2_projection_threads WHERE ${stillOpen}`),
      ).toEqual(kept);
      expect(ids(`SELECT stream_id AS id FROM orchestration_events WHERE ${stillOpen}`)).toEqual(
        kept,
      );
      expect(
        ids(
          "SELECT json_extract(payload_json, '$.guestShare.messages[0]') AS id FROM orchestration_v2_projection_threads WHERE thread_id = 'closed'",
        ),
      ).toEqual(["waiting"]);
      expect(live.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(1);
    } finally {
      live.close();
    }
  },
);

it("refuses a newer migration head and preserves an earlier pending restore", async () => {
  const f = await fixture();
  try {
    const first = await f.snapshot();
    const previous = await stageRestore(f.config, first.directory, f.plugin);
    const next = await f.snapshot();
    await NodeFSP.writeFile(
      NodePath.join(next.directory, "manifest.json"),
      JSON.stringify({ ...next.manifest, migrationHead: BUILD_MIGRATION_HEAD + 1 }),
    );
    await expect(stageRestore(f.config, next.directory, f.plugin)).rejects.toThrow("newer p0code");
    expect(await pendingRestore(f.config)).toEqual(previous);
    await cancelRestore(f.config);
    expect(await pendingRestore(f.config)).toBeNull();
  } finally {
    f.db.close();
  }
});

it.each(["tampered", "unlisted", "symlink", "traversal", "migration-lie"])(
  "refuses %s backups",
  async (kind) => {
    const f = await fixture();
    try {
      const { directory, manifest } = await f.snapshot();
      if (kind === "tampered")
        await NodeFSP.writeFile(NodePath.join(directory, "settings.json"), "changed");
      if (kind === "unlisted") await NodeFSP.writeFile(NodePath.join(directory, "extra"), "extra");
      if (kind === "symlink") {
        await NodeFSP.rm(NodePath.join(directory, "settings.json"));
        await NodeFSP.symlink(f.config.settingsPath, NodePath.join(directory, "settings.json"));
      }
      if (kind === "traversal")
        await NodeFSP.writeFile(
          NodePath.join(directory, "manifest.json"),
          JSON.stringify({
            ...manifest,
            files: [...manifest.files, { path: "../secrets/token", bytes: 0, sha256: "" }],
          }),
        );
      if (kind === "migration-lie")
        await NodeFSP.writeFile(
          NodePath.join(directory, "manifest.json"),
          JSON.stringify({ ...manifest, migrationHead: 0 }),
        );
      await expect(stageRestore(f.config, directory, f.plugin)).rejects.toThrow();
      expect(await pendingRestore(f.config)).toBeNull();
    } finally {
      f.db.close();
    }
  },
);

it("refuses directories outside the plugin data directory", async () => {
  const f = await fixture();
  try {
    await expect(stageRestore(f.config, f.root, f.plugin)).rejects.toThrow("inside");
  } finally {
    f.db.close();
  }
});

it("rolls back a failed install and leaves the verified snapshot available for retry", async () => {
  const f = await fixture();
  const { directory, manifest } = await f.snapshot();
  f.db.exec("INSERT INTO chats VALUES ('keep on failure')");
  f.db.close();
  const pending = await stageRestore(f.config, directory, f.plugin);
  await approveRestore(f.config, pending.id);
  const brokenConfig = {
    ...f.config,
    keybindingsConfigPath: NodePath.join(f.root, "missing-parent", "keybindings.json"),
  };
  await expect(applyApprovedRestore(brokenConfig)).rejects.toThrow();
  const live = new NodeSqlite.DatabaseSync(f.config.dbPath, { readOnly: true });
  try {
    expect(live.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(2);
  } finally {
    live.close();
  }
  expect(await pendingRestore(f.config)).toEqual(pending);
  expect(
    await verifySnapshot(NodePath.join(f.config.stateDir, "restore-pending", "snapshot")),
  ).toEqual(manifest);
  await applyApprovedRestore(f.config);
  expect(await pendingRestore(f.config)).toBeNull();
});

it("rewrites paths from the source home when restoring on another machine", async () => {
  const f = await fixture();
  const { directory } = await f.snapshot();
  f.db.close();
  const pending = await stageRestore(f.config, directory, f.plugin);
  await approveRestore(f.config, pending.id);
  await applyApprovedRestore({ ...f.config, baseDir: "/a-different-home/p0code" });
  expect(await NodeFSP.readFile(f.config.settingsPath, "utf8")).toContain(
    "/a-different-home/p0code/userdata/attachments",
  );
});

it("rejects migration names this build cannot apply even when the head is supported", async () => {
  const f = await fixture();
  try {
    f.db
      .prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?")
      .run("UnknownFutureLayout", BUILD_MIGRATION_HEAD);
    const { directory } = await f.snapshot();
    await expect(stageRestore(f.config, directory, f.plugin)).rejects.toThrow("newer p0code");
  } finally {
    f.db.close();
  }
});

it("recovers an interrupted replacement before opening the live database", async () => {
  const f = await fixture();
  const { directory, manifest } = await f.snapshot();
  f.db.exec("INSERT INTO chats VALUES ('survives interrupted restart')");
  f.db.close();
  await stageRestore(f.config, directory, f.plugin);
  const replaced = NodePath.join(f.config.stateDir, "restore-replaced-interrupted");
  const install = NodePath.join(f.config.stateDir, "restore-pending", "install");
  await NodeFSP.mkdir(replaced);
  await NodeFSP.mkdir(install);
  await NodeFSP.writeFile(
    NodePath.join(f.config.stateDir, "restore-transaction.json"),
    JSON.stringify({ replaced, committed: false }),
  );
  await NodeFSP.rename(f.config.dbPath, NodePath.join(replaced, "statev2.sqlite"));
  await NodeFSP.copyFile(
    NodePath.join(f.config.stateDir, "restore-pending", "snapshot", "statev2.sqlite"),
    f.config.dbPath,
  );
  await applyApprovedRestore(f.config);
  const live = new NodeSqlite.DatabaseSync(f.config.dbPath, { readOnly: true });
  try {
    expect(live.prepare("SELECT COUNT(*) AS n FROM chats").get()?.n).toBe(2);
  } finally {
    live.close();
  }
  expect(
    await verifySnapshot(NodePath.join(f.config.stateDir, "restore-pending", "snapshot")),
  ).toEqual(manifest);
});
