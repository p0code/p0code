import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";
import { Client, crypto, directory } from "acme-client";
import { certificateRetryDelay } from "./errors.ts";

export class HttpChallengeStore {
  private readonly entries = new Map<string, string>();
  set(hostname: string, token: string, authorization: string): void {
    this.entries.set(`${hostname.toLowerCase()}/${token}`, authorization);
  }
  delete(hostname: string, token: string): void {
    this.entries.delete(`${hostname.toLowerCase()}/${token}`);
  }
  get(hostname: string, path: string): string | undefined {
    const match = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]+)$/.exec(path);
    return match ? this.entries.get(`${hostname.toLowerCase()}/${match[1]}`) : undefined;
  }
}
export interface CertificateFiles {
  cert: string;
  key: string;
}
/** Holds private keys outside the certificate folder, e.g. in the OS keychain. */
export interface CertificateKeyStore {
  get(name: string): Promise<Buffer | undefined>;
  set(name: string, value: Buffer): Promise<void>;
}
export interface CertificateManagerOptions {
  directory: string;
  /** Without one, private keys are files in `directory`. */
  keys?: CertificateKeyStore;
  challenges: HttpChallengeStore;
  email?: string;
  directoryUrl?: string;
  byo?: CertificateFiles;
  /** `retryAt` is when the manager tries again; ACME failures retry with exponential backoff. */
  onError?: (error: Error, retryAt: number) => void;
  /** Called on first issuance and renewal success, including a background retry. */
  onSuccess?: (hostname: string) => void;
}
interface CertificateEntry {
  context: NodeTls.SecureContext;
  renewAt: number;
  expiresAt: number;
  hostname: string;
}
export const acmeDirectories = {
  production: directory.letsencrypt.production,
  staging: directory.letsencrypt.staging,
};

export class AcmeCertificateManager {
  private readonly entries = new Map<string, CertificateEntry>();
  private readonly pending = new Map<string, Promise<NodeTls.SecureContext>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last failed order per host; requests wait it out so retries cannot outrun the backoff. */
  private readonly failures = new Map<
    string,
    { readonly attempt: number; readonly retryAt: number; readonly error: Error }
  >();
  private accountKey: Promise<Buffer> | undefined;
  private stopped = false;
  accountUri: string | null = null;
  private readonly options: CertificateManagerOptions;
  constructor(options: CertificateManagerOptions) {
    this.options = options;
  }
  getSecureContext(hostname: string): Promise<NodeTls.SecureContext> {
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(hostname) || hostname.includes(".."))
      return Promise.reject(new Error("Invalid certificate hostname"));
    const cached = this.entries.get(hostname);
    if (cached && cached.renewAt > Date.now()) return Promise.resolve(cached.context);
    const existing = this.pending.get(hostname);
    if (existing) return existing;
    // Every TLS handshake asks for a context, so without this a client reconnecting every few
    // seconds would order a certificate each time and hit the Let's Encrypt limit anyway.
    const failure = this.failures.get(hostname);
    if (failure && failure.retryAt > Date.now()) {
      const valid = this.entries.get(hostname);
      return valid && valid.expiresAt > Date.now()
        ? Promise.resolve(valid.context)
        : Promise.reject(failure.error);
    }
    return this.attempt(hostname);
  }
  /** Clears recorded failure backoff and immediately retries issuance for `hostname`. */
  retryNow(hostname: string): Promise<NodeTls.SecureContext> {
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(hostname) || hostname.includes(".."))
      return Promise.reject(new Error("Invalid certificate hostname"));
    clearTimeout(this.timers.get(hostname));
    this.timers.delete(hostname);
    this.failures.delete(hostname);
    return this.attempt(hostname);
  }
  private attempt(hostname: string): Promise<NodeTls.SecureContext> {
    const existing = this.pending.get(hostname);
    if (existing) return existing;
    const result = this.load(hostname)
      .then((context) => {
        this.failures.delete(hostname);
        this.options.onSuccess?.(hostname);
        return context;
      })
      .catch((cause: unknown) => {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const attempt = this.failures.get(hostname)?.attempt ?? 0;
        const retryAt = Date.now() + certificateRetryDelay(attempt);
        this.failures.set(hostname, { attempt: attempt + 1, retryAt, error });
        this.options.onError?.(error, retryAt);
        this.schedule(hostname, retryAt - Date.now());
        const valid = this.entries.get(hostname);
        if (!valid || valid.expiresAt <= Date.now()) throw error;
        return valid.context;
      })
      .finally(() => this.pending.delete(hostname));
    this.pending.set(hostname, result);
    return result;
  }
  private async persist(path: string, bytes: string | Buffer): Promise<void> {
    const temporary = `${path}.${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
    await NodeFSP.writeFile(temporary, bytes, { mode: 0o600 });
    await NodeFSP.rename(temporary, path);
  }
  private async getAccountKey(): Promise<Buffer> {
    const path = NodePath.join(this.options.directory, "account.key");
    const keys = this.options.keys;
    const stored = await keys?.get("account");
    if (stored) return stored;
    try {
      const key = await NodeFSP.readFile(path);
      if (keys) {
        await keys.set("account", key);
        await NodeFSP.rm(path, { force: true });
      }
      return key;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const key = await crypto.createPrivateKey();
      if (keys) await keys.set("account", key);
      else await this.persist(path, key);
      return key;
    }
  }
  private async load(hostname: string): Promise<NodeTls.SecureContext> {
    await NodeFSP.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    if (!this.accountUri && !this.options.byo) {
      try {
        const stored: unknown = JSON.parse(
          await NodeFSP.readFile(NodePath.join(this.options.directory, "account.json"), "utf8"),
        );
        if (
          stored &&
          typeof stored === "object" &&
          "directoryUrl" in stored &&
          stored.directoryUrl === (this.options.directoryUrl ?? acmeDirectories.production) &&
          "uri" in stored &&
          typeof stored.uri === "string"
        )
          this.accountUri = stored.uri;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    let cert: Buffer | undefined;
    let key: Buffer | undefined;
    const path = NodePath.join(this.options.directory, `${hostname}.json`);
    if (this.options.byo) {
      [cert, key] = await Promise.all([
        NodeFSP.readFile(this.options.byo.cert),
        NodeFSP.readFile(this.options.byo.key),
      ]);
    } else {
      try {
        const stored: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
        if (
          stored &&
          typeof stored === "object" &&
          "cert" in stored &&
          typeof stored.cert === "string"
        ) {
          cert = Buffer.from(stored.cert);
          const fileKey =
            "key" in stored && typeof stored.key === "string" ? Buffer.from(stored.key) : undefined;
          const keys = this.options.keys;
          if (keys && fileKey) {
            // Written by an earlier version; the key moves out of the file.
            await keys.set(`tls-${hostname}`, fileKey);
            await this.persist(path, JSON.stringify({ cert: stored.cert }));
          }
          key = fileKey ?? (await keys?.get(`tls-${hostname}`));
          // A crash between saving a renewed key and its certificate leaves a pair that
          // does not match; issue again instead of failing every handshake.
          if (
            key &&
            !new NodeCrypto.X509Certificate(cert).checkPrivateKey(NodeCrypto.createPrivateKey(key))
          )
            key = undefined;
        } else throw new Error("Invalid stored certificate");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    const renewal = (pem: Buffer): number => {
      const parsed = new NodeCrypto.X509Certificate(pem);
      if (!parsed.checkHost(hostname)) throw new Error("Certificate does not cover hostname");
      const start = Date.parse(parsed.validFrom);
      return start + ((Date.parse(parsed.validTo) - start) * 2) / 3;
    };
    if (
      cert &&
      key &&
      !this.entries.has(hostname) &&
      Date.parse(new NodeCrypto.X509Certificate(cert).validTo) > Date.now()
    ) {
      this.entries.set(hostname, {
        context: NodeTls.createSecureContext({ cert, key, minVersion: "TLSv1.2" }),
        renewAt: renewal(cert),
        expiresAt: Date.parse(new NodeCrypto.X509Certificate(cert).validTo),
        hostname,
      });
    }
    if (!cert || !key || (!this.options.byo && renewal(cert) <= Date.now())) {
      this.accountKey ??= this.getAccountKey();
      const directoryUrl = this.options.directoryUrl ?? acmeDirectories.production;
      const accountPath = NodePath.join(this.options.directory, "account.json");
      try {
        const stored: unknown = JSON.parse(await NodeFSP.readFile(accountPath, "utf8"));
        if (
          stored &&
          typeof stored === "object" &&
          "directoryUrl" in stored &&
          stored.directoryUrl === directoryUrl &&
          "uri" in stored &&
          typeof stored.uri === "string"
        )
          this.accountUri = stored.uri;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      const client = new Client({
        directoryUrl,
        accountKey: await this.accountKey,
        ...(this.accountUri ? { accountUrl: this.accountUri } : {}),
      });
      if (!this.accountUri) {
        await client.createAccount({
          termsOfServiceAgreed: true,
          ...(this.options.email ? { contact: [`mailto:${this.options.email}`] } : {}),
        });
        this.accountUri = client.getAccountUrl();
        await this.persist(accountPath, JSON.stringify({ directoryUrl, uri: this.accountUri }));
      }
      const [newKey, csr] = await crypto.createCsr({ commonName: hostname });
      const newCert = await client.auto({
        csr,
        ...(this.options.email ? { email: this.options.email } : {}),
        termsOfServiceAgreed: true,
        // NAT may prevent the host from reaching its own public address. The CA still
        // performs HTTP-01 validation and must return a valid authorization.
        skipChallengeVerification: true,
        challengePriority: ["http-01"],
        challengeCreateFn: async (authz, challenge, authorization) => {
          this.options.challenges.set(authz.identifier.value, challenge.token, authorization);
        },
        challengeRemoveFn: async (authz, challenge) => {
          this.options.challenges.delete(authz.identifier.value, challenge.token);
        },
      });
      cert = Buffer.from(newCert);
      key = newKey;
      if (this.options.keys) {
        await this.options.keys.set(`tls-${hostname}`, key);
        await this.persist(path, JSON.stringify({ cert: cert.toString() }));
      } else {
        await this.persist(path, JSON.stringify({ cert: cert.toString(), key: key.toString() }));
      }
    }
    const context = NodeTls.createSecureContext({ cert, key, minVersion: "TLSv1.2" });
    const renewAt = renewal(cert);
    this.entries.set(hostname, {
      context,
      renewAt,
      expiresAt: Date.parse(new NodeCrypto.X509Certificate(cert).validTo),
      hostname,
    });
    this.schedule(hostname, Math.max(60_000, renewAt - Date.now()));
    return context;
  }
  private schedule(hostname: string, delay: number): void {
    clearTimeout(this.timers.get(hostname));
    if (this.stopped) return;
    const timer = setTimeout(
      // A failed attempt schedules its own backoff in getSecureContext's catch.
      () => void this.attempt(hostname).catch(() => {}),
      Math.min(delay, 2_147_483_647),
    );
    timer.unref();
    this.timers.set(hostname, timer);
  }
  close(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
