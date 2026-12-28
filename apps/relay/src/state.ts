// Node-native relay adapter has no Effect runtime; timers and clocks follow socket/token lifetimes.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off extendsNativeError:off
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { validatePublicKey } from "@t3tools/relay-tunnel/auth";
import { parseHostLabel } from "@t3tools/relay-tunnel/mux";

export interface EnrolledEnvironment {
  slug: string;
  publicKey: string;
  createdAt: number;
  /** The account that owns this environment, or null for accountless enrollment. */
  userId: string | null;
}
export interface RelayUser {
  username: string;
  createdAt: number;
  disabled: boolean;
}
interface UserRow {
  username: string;
  salt: string;
  hash: string;
  createdAt: number;
  disabled: number;
}
interface EnvironmentRow {
  slug: string;
  publicKey: string;
  createdAt: number;
  userId: string | null;
}
/** A wrong username, a wrong password and a disabled account fail identically. */
export class InvalidCredentialsError extends Error {
  constructor() {
    super("Invalid username or password");
  }
}
/** Authenticated, but the environment's slug or key already belongs to someone else. */
export class LinkConflictError extends Error {}
/** Too many password hashes are already queued; the caller should try again shortly. */
export class RelayBusyError extends Error {}
export class UserExistsError extends Error {
  constructor() {
    super("Username is already taken");
  }
}
/** Signup and CLI passwords must be at least this long. */
export const MIN_PASSWORD_LENGTH = 12;
export const PORTAL_SESSION_SECONDS = 15 * 60;
// Validate the grant and current account in the same statement as each code or session use.
const ACTIVE_UPDATE_ACCESS = `EXISTS (
  SELECT 1 FROM update_grants g JOIN users u ON u.username = g.userId
  WHERE g.id = update_access.grantId AND u.salt = update_access.userSalt AND u.disabled = 0
)`;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
/** scrypt runs on libuv's pool of four threads, which DNS and file access also need. */
const HASH_CONCURRENCY = 2;
const HASH_QUEUE = 16;
const USERNAME = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const SLUG = /^[a-z][a-z0-9]{5,31}$/;
// Verifying against this for an unknown username keeps the scrypt cost indistinguishable.
const DUMMY_SALT = "00000000000000000000000000000000";
const DUMMY_HASH = Buffer.alloc(64);

export class RelayState {
  private readonly db: NodeSqlite.DatabaseSync;
  private hashing = 0;
  private readonly hashQueue: Array<() => void> = [];
  constructor(path: string) {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS environments (slug TEXT PRIMARY KEY, publicKey TEXT NOT NULL, createdAt INTEGER NOT NULL, userId TEXT);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL, userId TEXT);
      CREATE TABLE IF NOT EXISTS operator_codes (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS update_grants (userId TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS update_access (
        hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL, grantId TEXT NOT NULL,
        userSalt TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('code', 'request', 'status'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_update_code ON update_access(grantId) WHERE phase = 'code';
      CREATE TABLE IF NOT EXISTS portal_sessions (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL, userId TEXT, userSalt TEXT);
      CREATE TABLE IF NOT EXISTS blocked_labels (label TEXT PRIMARY KEY, createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS retired_slugs (slug TEXT PRIMARY KEY, publicKey TEXT NOT NULL, retiredAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, createdAt INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);`);
    this.migrate();
  }
  /** Existing environments and unused tokens keep their original ownership. */
  private migrate(): void {
    const columns = this.db.prepare("PRAGMA table_info(environments)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "userId"))
      this.db.exec("ALTER TABLE environments ADD COLUMN userId TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS environments_userId ON environments(userId)");
    const tokenColumns = this.db.prepare("PRAGMA table_info(tokens)").all() as { name: string }[];
    if (!tokenColumns.some((column) => column.name === "userId"))
      this.db.exec("ALTER TABLE tokens ADD COLUMN userId TEXT");
  }
  purgeExpiredTokens(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM tokens WHERE expiresAt <= ?").run(now);
    this.db.prepare("DELETE FROM operator_codes WHERE expiresAt <= ?").run(now);
    this.db.prepare("DELETE FROM update_access WHERE expiresAt <= ?").run(now);
    this.db.prepare("DELETE FROM portal_sessions WHERE expiresAt <= ?").run(now);
  }
  /**
   * Mints a one-time enrollment token. With `username`, the environment that redeems it is owned by
   * that account, exactly as if it had signed in with the account's password.
   */
  issueToken(ttlMs = 60 * 60 * 1000, username?: string): string {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Token TTL must be positive");
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const hash = this.hash(token);
    const expiresAt = Date.now() + ttlMs;
    if (username === undefined) {
      this.db.prepare("INSERT INTO tokens (hash, expiresAt) VALUES (?, ?)").run(hash, expiresAt);
    } else {
      const result = this.db
        .prepare(
          "INSERT INTO tokens (hash, expiresAt, userId) SELECT ?, ?, username FROM users WHERE username = ? AND disabled = 0",
        )
        .run(hash, expiresAt, username.trim().toLowerCase());
      if (!result.changes) throw new Error(`Unknown user: ${username}`);
    }
    return token;
  }
  private hash(token: string): string {
    return NodeCrypto.createHash("sha256").update(token).digest("hex");
  }
  private async derive(password: string, salt: string): Promise<Buffer> {
    if (this.hashing < HASH_CONCURRENCY) this.hashing++;
    else {
      if (this.hashQueue.length >= HASH_QUEUE) throw new RelayBusyError("Too many sign-ins");
      await new Promise<void>((resolve) => this.hashQueue.push(resolve));
    }
    try {
      return await new Promise<Buffer>((resolve, reject) =>
        NodeCrypto.scrypt(password, salt, 64, SCRYPT, (error, key) =>
          error ? reject(error) : resolve(key),
        ),
      );
    } finally {
      const next = this.hashQueue.shift();
      if (next) next();
      else this.hashing--;
    }
  }
  private normalizeUsername(username: string): string {
    const name = username.trim().toLowerCase();
    if (!USERNAME.test(name))
      throw new Error(
        "Username must be 3–32 lowercase letters, digits, dots, dashes or underscores",
      );
    return name;
  }
  private requirePassword(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH)
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  /** Adds a password account. `password` is never stored, only its salted scrypt hash. */
  async addUser(username: string, password: string): Promise<RelayUser> {
    const name = this.normalizeUsername(username);
    this.requirePassword(password);
    const salt = NodeCrypto.randomBytes(16).toString("hex");
    const hash = (await this.derive(password, salt)).toString("hex");
    const createdAt = Date.now();
    try {
      this.db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, 0)").run(name, salt, hash, createdAt);
    } catch {
      throw new UserExistsError();
    }
    return { username: name, createdAt, disabled: false };
  }
  async setPassword(username: string, password: string): Promise<boolean> {
    const name = username.trim().toLowerCase();
    this.requirePassword(password);
    const salt = NodeCrypto.randomBytes(16).toString("hex");
    const hash = (await this.derive(password, salt)).toString("hex");
    return (
      this.db
        .prepare("UPDATE users SET salt = ?, hash = ? WHERE username = ?")
        .run(salt, hash, name).changes === 1
    );
  }
  listUsers(): RelayUser[] {
    const rows = this.db
      .prepare("SELECT username, createdAt, disabled FROM users ORDER BY username")
      .all() as { username: string; createdAt: number; disabled: number }[];
    return rows.map((row) => ({
      username: row.username,
      createdAt: row.createdAt,
      disabled: row.disabled !== 0,
    }));
  }
  userCount(): number {
    return Number(
      (this.db.prepare("SELECT count(*) AS count FROM users").get() as { count: number }).count,
    );
  }
  /**
   * Removes the account and revokes every environment it owns, so their tunnels close. Unused setup
   * links are invalidated as part of the same transaction.
   */
  removeUser(username: string): { removed: boolean; revoked: string[] } {
    const name = username.trim().toLowerCase();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db.prepare("SELECT 1 FROM users WHERE username = ?").get(name);
      if (exists === undefined) {
        this.db.exec("ROLLBACK");
        return { removed: false, revoked: [] };
      }
      const revoked = (
        this.db.prepare("SELECT slug FROM environments WHERE userId = ?").all(name) as {
          slug: string;
        }[]
      ).map((row) => row.slug);
      for (const slug of revoked) this.retire(slug);
      this.db.prepare("DELETE FROM tokens WHERE userId = ?").run(name);
      this.db.prepare("DELETE FROM update_grants WHERE userId = ?").run(name);
      this.db.prepare("DELETE FROM users WHERE username = ?").run(name);
      this.db.exec("COMMIT");
      return { removed: true, revoked };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private userRow(username: string): UserRow | undefined {
    return this.db
      .prepare("SELECT * FROM users WHERE username = ?")
      .get(username.trim().toLowerCase()) as UserRow | undefined;
  }
  /** Runs one scrypt no matter what, so a missing or disabled user costs the same as a wrong one. */
  private async verifyPassword(user: UserRow | undefined, password: string): Promise<boolean> {
    const actual = await this.derive(password, user?.salt ?? DUMMY_SALT);
    const expected = user ? Buffer.from(user.hash, "hex") : DUMMY_HASH;
    const equal = expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual);
    return equal && user !== undefined && user.disabled === 0;
  }
  issueOperatorCode(): string {
    const code = NodeCrypto.randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO operator_codes VALUES (?, ?)")
      .run(this.hash(code), Date.now() + 300_000);
    return code;
  }
  signInOperator(code: string): string | undefined {
    const result = this.db
      .prepare("DELETE FROM operator_codes WHERE hash = ? AND expiresAt > ?")
      .run(this.hash(code), Date.now());
    return result.changes ? this.createPortalSession(null) : undefined;
  }
  updateAccounts(): Set<string> {
    return new Set(
      this.db
        .prepare("SELECT userId FROM update_grants")
        .all()
        .map((row) => String(row.userId)),
    );
  }
  /** Bind the operator's choice to the account shown, even when a name is reused. */
  setUpdatePermission(username: string, createdAt: number, allow: boolean): boolean {
    if (!Number.isSafeInteger(createdAt)) return false;
    const result = allow
      ? this.db
          .prepare(`INSERT OR IGNORE INTO update_grants
          SELECT username, ? FROM users WHERE username = ? AND createdAt = ? AND disabled = 0`)
          .run(NodeCrypto.randomUUID(), username, createdAt)
      : this.db
          .prepare(`DELETE FROM update_grants WHERE userId IN
          (SELECT username FROM users WHERE username = ? AND createdAt = ?)`)
          .run(username, createdAt);
    return result.changes === 1;
  }
  /** Only the most recent unused code works. Leave active status polling alone. */
  issueUpdateCode(accountSession: string): string | undefined {
    const code = NodeCrypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const result = this.db
      .prepare(`INSERT OR REPLACE INTO update_access
      SELECT ?, ?, g.id, u.salt, 'code' FROM portal_sessions p
      JOIN users u ON u.username = p.userId AND u.salt = p.userSalt
      JOIN update_grants g ON g.userId = u.username
      WHERE p.hash = ? AND p.expiresAt > ? AND u.disabled = 0`)
      .run(this.hash(code), now + 300_000, this.hash(accountSession), now);
    return result.changes ? code : undefined;
  }
  /** Atomically exchange a code for a bearer token that is never a portal session. */
  openUpdateSession(code: string): string | undefined {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const result = this.db
      .prepare(`UPDATE update_access SET hash = ?, expiresAt = ?, phase = 'request'
      WHERE hash = ? AND expiresAt > ? AND phase = 'code' AND ${ACTIVE_UPDATE_ACCESS}`)
      .run(this.hash(token), now + PORTAL_SESSION_SECONDS * 1000, this.hash(code), now);
    return result.changes ? token : undefined;
  }
  authorizeUpdate(token: string, start: boolean): boolean {
    if (this.portalSession(token)?.role === "operator") return true;
    const valid = `hash = ? AND expiresAt > ? AND ${ACTIVE_UPDATE_ACCESS}`;
    const args = [this.hash(token), Date.now()];
    if (start)
      return (
        this.db
          .prepare(`UPDATE update_access SET phase = 'status'
        WHERE phase = 'request' AND ${valid}`)
          .run(...args).changes === 1
      );
    return (
      this.db
        .prepare(`SELECT 1 FROM update_access
      WHERE phase IN ('request','status') AND ${valid}`)
        .get(...args) !== undefined
    );
  }
  async signInAccount(username: string, password: string): Promise<string | undefined> {
    const user = this.userRow(username);
    if (!(await this.verifyPassword(user, password)) || !user) return undefined;
    return this.createPortalSession(user);
  }
  private createPortalSession(user: UserRow | null): string {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO portal_sessions VALUES (?, ?, ?, ?)")
      .run(
        this.hash(token),
        Date.now() + PORTAL_SESSION_SECONDS * 1000,
        user?.username ?? null,
        user?.salt ?? null,
      );
    return token;
  }
  signOut(token: string): void {
    this.db.prepare("DELETE FROM portal_sessions WHERE hash = ?").run(this.hash(token));
    this.db
      .prepare("DELETE FROM update_access WHERE hash = ? AND phase != 'code'")
      .run(this.hash(token));
  }
  portalSession(token: string) {
    const row = this.db
      .prepare("SELECT userId, userSalt FROM portal_sessions WHERE hash = ? AND expiresAt > ?")
      .get(this.hash(token), Date.now());
    if (!row) return undefined;
    if (row.userId === null) return { role: "operator" as const };
    const { userId, userSalt } = row;
    if (typeof userId !== "string" || typeof userSalt !== "string") return undefined;
    // A password reset or re-created account gets a new salt. Check it in the same
    // snapshot as the ownership lookup, even if the CLI changed it during sign-in.
    const rows = this.db
      .prepare(`SELECT e.slug, e.publicKey, g.id IS NOT NULL AS canUpdate FROM users u
      LEFT JOIN update_grants g ON g.userId = u.username
      LEFT JOIN environments e ON e.userId = u.username
      WHERE u.username = ? AND u.salt = ? AND u.disabled = 0 ORDER BY e.slug`)
      .all(userId, userSalt);
    if (!rows.length) return undefined;
    return {
      role: "account" as const,
      username: userId,
      canUpdate: rows[0]?.canUpdate === 1,
      environments: rows.flatMap(({ slug, publicKey }) =>
        slug === null ? [] : [{ slug: String(slug), publicKey: String(publicKey), userId }],
      ),
    };
  }
  enroll(token: string, publicKey: string, desiredSlug?: string): EnrolledEnvironment {
    validatePublicKey(publicKey);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("DELETE FROM tokens WHERE hash = ? AND expiresAt > ? RETURNING userId")
        .get(this.hash(token), Date.now()) as { userId: string | null } | undefined;
      if (row === undefined) throw new Error("Invalid or expired enrollment token");
      const owner = row.userId;
      if (owner !== null) {
        // The account may have been disabled since the token was minted.
        const user = this.userRow(owner);
        if (!user || user.disabled !== 0) throw new Error("Invalid or expired enrollment token");
      }
      const environment = this.linkEnvironment(owner, publicKey, desiredSlug);
      this.db.exec("COMMIT");
      return environment;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /**
   * Links an environment for an account. The same account re-linking the same public key keeps its
   * slug; a key or a slug that already belongs to anyone else is refused. Credential failures are
   * indistinguishable from unknown accounts.
   */
  async enrollForUser(input: {
    username: string;
    password: string;
    publicKey: string;
    desiredSlug?: string;
  }): Promise<EnrolledEnvironment> {
    validatePublicKey(input.publicKey);
    const user = this.userRow(input.username);
    if (!(await this.verifyPassword(user, input.password)) || user === undefined)
      throw new InvalidCredentialsError();
    const owner = user.username;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // The account can be removed or its password changed while the hash runs.
      const current = this.userRow(owner);
      if (current?.hash !== user.hash || current.disabled !== 0)
        throw new InvalidCredentialsError();
      const environment = this.linkEnvironment(owner, input.publicKey, input.desiredSlug);
      this.db.exec("COMMIT");
      return environment;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  // Run inside the enrollment transaction so a rejected link leaves its token unused.
  private linkEnvironment(
    owner: string | null,
    publicKey: string,
    desiredSlug?: string,
  ): EnrolledEnvironment {
    if (owner !== null) {
      const byKey = this.db
        .prepare("SELECT * FROM environments WHERE publicKey = ? ORDER BY createdAt")
        .all(publicKey) as unknown as EnvironmentRow[];
      const owned = byKey.find((environment) => environment.userId === owner);
      if (owned) return { ...owned };
      if (byKey.length) throw new LinkConflictError("This environment is already linked");
    }
    let slug = desiredSlug;
    if (slug === undefined) {
      do {
        slug = `e${NodeCrypto.randomBytes(5).toString("hex")}`;
      } while (this.get(slug) || this.retiredByOther(slug, publicKey));
    } else {
      if (!SLUG.test(slug))
        throw new Error("Slug must be 6–32 lowercase letters/digits, starting with a letter");
      if (this.get(slug)) throw new LinkConflictError("That slug is already in use");
      if (this.retiredByOther(slug, publicKey))
        throw new LinkConflictError("That slug is reserved");
    }
    const createdAt = Date.now();
    this.db
      .prepare("INSERT INTO environments (slug, publicKey, createdAt, userId) VALUES (?, ?, ?, ?)")
      .run(slug, publicKey, createdAt, owner);
    this.release(slug);
    return { slug, publicKey, createdAt, userId: owner };
  }
  get(slug: string): EnrolledEnvironment | undefined {
    return this.db.prepare("SELECT * FROM environments WHERE slug = ?").get(slug) as
      | EnrolledEnvironment
      | undefined;
  }
  /** Check the exact enrollment from the handshake, including revocation followed by re-linking. */
  isActiveAccountEnvironment(environment: EnrolledEnvironment): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM environments e JOIN users u ON u.username = e.userId
      WHERE e.slug = ? AND e.publicKey = ? AND e.createdAt = ? AND e.userId = ? AND u.disabled = 0`)
        .get(environment.slug, environment.publicKey, environment.createdAt, environment.userId),
    );
  }
  peersFor(environment: EnrolledEnvironment): string[] {
    if (environment.userId === null) return [];
    const rows = this.db
      .prepare(
        "SELECT slug FROM environments WHERE userId = ? AND slug <> ? ORDER BY slug LIMIT 64",
      )
      .all(environment.userId, environment.slug);
    return rows.map((row) => String(row.slug));
  }
  list(): EnrolledEnvironment[] {
    return this.db
      .prepare("SELECT * FROM environments ORDER BY createdAt")
      .all() as unknown as EnrolledEnvironment[];
  }
  revoke(slug: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = this.retire(slug);
      this.db.exec("COMMIT");
      return removed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /**
   * Removes an environment but reserves its slug for the same key: saved clients still trust that
   * hostname, so another tenant must not inherit it.
   */
  private retire(slug: string): boolean {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO retired_slugs SELECT slug, publicKey, ? FROM environments WHERE slug = ?",
      )
      .run(Date.now(), slug);
    return this.db.prepare("DELETE FROM environments WHERE slug = ?").run(slug).changes === 1;
  }
  private retiredByOther(slug: string, publicKey: string): boolean {
    const row = this.db.prepare("SELECT publicKey FROM retired_slugs WHERE slug = ?").get(slug);
    return row !== undefined && row.publicKey !== publicKey;
  }
  /** Lets anyone enroll a revoked slug again. */
  release(slug: string): boolean {
    return this.db.prepare("DELETE FROM retired_slugs WHERE slug = ?").run(slug).changes === 1;
  }
  /** Operator takedown of one public tunnel name (`docs-abcdef`) without revoking its environment. */
  block(label: string): boolean {
    this.requireNameLabel(label);
    return (
      this.db.prepare("INSERT OR IGNORE INTO blocked_labels VALUES (?, ?)").run(label, Date.now())
        .changes === 1
    );
  }
  unblock(label: string): boolean {
    this.requireNameLabel(label);
    return this.db.prepare("DELETE FROM blocked_labels WHERE label = ?").run(label).changes === 1;
  }
  /**
   * Blocking a bare `<slug>` or `<port>-<slug>` label would take down the environment's own host
   * without revoking it; those are `revoke`'s job, and ports are not public takedown units.
   */
  private requireNameLabel(label: string): void {
    const parsed = parseHostLabel(label);
    if (!parsed) throw new Error(`Not a relay hostname label: ${label}`);
    if (parsed.name === undefined)
      throw new Error(`Blocked labels are public tunnel names like docs-abcdef, not: ${label}`);
  }
  isBlocked(label: string): boolean {
    return this.db.prepare("SELECT 1 FROM blocked_labels WHERE label = ?").get(label) !== undefined;
  }
  blockedLabels(): string[] {
    return this.db
      .prepare("SELECT label FROM blocked_labels ORDER BY createdAt")
      .all()
      .map((row) => String(row.label));
  }
  close(): void {
    this.db.close();
  }
}
