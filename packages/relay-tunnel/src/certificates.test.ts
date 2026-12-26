import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { Client, crypto } from "acme-client";
import { expect, it, vi } from "vite-plus/test";
import { AcmeCertificateManager, HttpChallengeStore } from "./certificates.ts";
import { certificateRetryDelay } from "./errors.ts";
import { testCertificate } from "./testing/certificate.ts";

it("issues HTTP-01 certificates once per host, persists keys, reuses them after restart and renews at two thirds", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-certs-"));
  const fixture = testCertificate(directory, "abcdef.relay.test");
  const challenges = new HttpChallengeStore();
  const certificateDirectory = NodePath.join(directory, "managed");
  const parsed = new NodeCrypto.X509Certificate(fixture.cert);
  const start = Date.parse(parsed.validFrom);
  const renewal = start + ((Date.parse(parsed.validTo) - start) * 2) / 3;
  const manager = new AcmeCertificateManager({
    directory: certificateDirectory,
    challenges,
    directoryUrl: "https://acme.invalid/directory",
  });
  const restarted = new AcmeCertificateManager({ directory: certificateDirectory, challenges });
  using _account = vi
    .spyOn(Client.prototype, "createAccount")
    .mockResolvedValue({ status: "valid", orders: "https://acme.invalid/orders" });
  using _uri = vi
    .spyOn(Client.prototype, "getAccountUrl")
    .mockReturnValue("https://acme.invalid/acct/123");
  using _csr = vi.spyOn(crypto, "createCsr").mockResolvedValue([fixture.key, Buffer.from("csr")]);
  using issued = vi.spyOn(Client.prototype, "auto").mockImplementation(async (options) => {
    expect(options.skipChallengeVerification).toBe(true);
    const challenge = {
      type: "http-01" as const,
      status: "pending" as const,
      token: "token",
      url: "https://acme.invalid/challenge",
    };
    const auth = {
      identifier: { type: "dns", value: "abcdef.relay.test" },
      status: "pending" as const,
      challenges: [challenge],
      url: "https://acme.invalid/auth",
    };
    await options.challengeCreateFn(auth, challenge, "key-authorization");
    expect(challenges.get("abcdef.relay.test", "/.well-known/acme-challenge/token")).toBe(
      "key-authorization",
    );
    expect(challenges.get("ABCDEF.RELAY.TEST", "/.well-known/acme-challenge/token")).toBe(
      "key-authorization",
    );
    expect(challenges.get("other.relay.test", "/.well-known/acme-challenge/token")).toBeUndefined();
    expect(
      challenges.get("abcdef.relay.test", "/.well-known/acme-challenge/token/extra"),
    ).toBeUndefined();
    await options.challengeRemoveFn(auth, challenge, "key-authorization");
    expect(
      challenges.get("abcdef.relay.test", "/.well-known/acme-challenge/token"),
    ).toBeUndefined();
    return fixture.cert.toString();
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(start + 1000);
    const contexts = await Promise.all([
      manager.getSecureContext("abcdef.relay.test"),
      manager.getSecureContext("abcdef.relay.test"),
    ]);
    expect(contexts[0]).toBe(contexts[1]);
    expect(issued).toHaveBeenCalledTimes(1);
    const persisted = await NodeFSP.readFile(
      NodePath.join(certificateDirectory, "abcdef.relay.test.json"),
      "utf8",
    );
    expect(JSON.parse(persisted)).toEqual({
      cert: fixture.cert.toString(),
      key: fixture.key.toString(),
    });
    expect(
      (await NodeFSP.stat(NodePath.join(certificateDirectory, "abcdef.relay.test.json"))).mode &
        0o777,
    ).toBe(0o600);
    await restarted.getSecureContext("abcdef.relay.test");
    expect(issued).toHaveBeenCalledTimes(1);
    vi.setSystemTime(renewal - 1);
    await manager.getSecureContext("abcdef.relay.test");
    expect(issued).toHaveBeenCalledTimes(1);
    vi.setSystemTime(renewal);
    await manager.getSecureContext("abcdef.relay.test");
    expect(issued).toHaveBeenCalledTimes(2);
    const valid = await manager.getSecureContext("abcdef.relay.test");
    issued.mockRejectedValue(new Error("ACME unavailable"));
    expect(await manager.getSecureContext("abcdef.relay.test")).toBe(valid);
    vi.setSystemTime(Date.parse(parsed.validTo) + 1);
    await expect(manager.getSecureContext("abcdef.relay.test")).rejects.toThrow("ACME unavailable");
  } finally {
    manager.close();
    restarted.close();
    vi.useRealTimers();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("loads BYO certificates and rejects names outside their coverage", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-byo-"));
  const fixture = testCertificate(directory, "*.relay.test", "wildcard");
  const manager = new AcmeCertificateManager({
    directory,
    challenges: new HttpChallengeStore(),
    byo: { cert: fixture.certFile, key: fixture.keyFile },
  });
  try {
    await manager.getSecureContext("abcdef.relay.test");
    await manager.getSecureContext("3000-abcdef.relay.test");
    await expect(manager.getSecureContext("other.example.com")).rejects.toThrow("does not cover");
    await expect(manager.getSecureContext("../../bad")).rejects.toThrow("Invalid");
  } finally {
    manager.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("keeps private keys in the key store and moves keys earlier versions wrote to files", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-cert-keys-"));
  const fixture = testCertificate(directory, "abcdef.relay.test");
  const certificateDirectory = NodePath.join(directory, "managed");
  await NodeFSP.mkdir(certificateDirectory, { recursive: true });
  const stored = new Map<string, Buffer>();
  const keys = {
    get: async (name: string) => stored.get(name),
    set: async (name: string, value: Buffer) => void stored.set(name, value),
  };
  const certificatePath = NodePath.join(certificateDirectory, "abcdef.relay.test.json");
  await NodeFSP.writeFile(
    certificatePath,
    JSON.stringify({ cert: fixture.cert.toString(), key: fixture.key.toString() }),
  );
  await NodeFSP.writeFile(NodePath.join(certificateDirectory, "account.key"), "legacy account");
  const parsed = new NodeCrypto.X509Certificate(fixture.cert);
  const start = Date.parse(parsed.validFrom);
  const renewal = start + ((Date.parse(parsed.validTo) - start) * 2) / 3;
  const manager = new AcmeCertificateManager({
    directory: certificateDirectory,
    challenges: new HttpChallengeStore(),
    directoryUrl: "https://acme.invalid/directory",
    keys,
  });
  using _account = vi
    .spyOn(Client.prototype, "createAccount")
    .mockResolvedValue({ status: "valid", orders: "https://acme.invalid/orders" });
  using _uri = vi
    .spyOn(Client.prototype, "getAccountUrl")
    .mockReturnValue("https://acme.invalid/acct/123");
  using _csr = vi.spyOn(crypto, "createCsr").mockResolvedValue([fixture.key, Buffer.from("csr")]);
  using issued = vi
    .spyOn(Client.prototype, "auto")
    .mockImplementation(async () => fixture.cert.toString());
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(start + 1000);
    await manager.getSecureContext("abcdef.relay.test");
    expect(issued).toHaveBeenCalledTimes(0);
    expect(JSON.parse(await NodeFSP.readFile(certificatePath, "utf8"))).toEqual({
      cert: fixture.cert.toString(),
    });
    expect(stored.get("tls-abcdef.relay.test")?.toString()).toBe(fixture.key.toString());

    vi.setSystemTime(renewal);
    await manager.getSecureContext("abcdef.relay.test");
    expect(issued).toHaveBeenCalledTimes(1);
    expect(stored.get("account")?.toString()).toBe("legacy account");
    expect(await NodeFSP.readdir(certificateDirectory)).not.toContain("account.key");
    expect(JSON.parse(await NodeFSP.readFile(certificatePath, "utf8"))).toEqual({
      cert: fixture.cert.toString(),
    });
  } finally {
    manager.close();
    vi.useRealTimers();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("waits out the backoff after a failed order instead of retrying on every handshake", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-certs-"));
  const epoch = Date.parse("2026-01-01T00:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"], now: epoch });
  const onError = vi.fn<(error: Error, retryAt: number) => void>();
  const manager = new AcmeCertificateManager({
    directory,
    challenges: new HttpChallengeStore(),
    byo: {
      cert: NodePath.join(directory, "missing.pem"),
      key: NodePath.join(directory, "missing.key"),
    },
    onError,
  });
  try {
    const first = await manager.getSecureContext("relay.test").catch((error: unknown) => error);
    const second = await manager.getSecureContext("relay.test").catch((error: unknown) => error);

    expect(first).toBeInstanceOf(Error);
    expect(second).toBe(first);
    expect(onError).toHaveBeenCalledTimes(1);
    // The first retry waits the five-minute base delay.
    expect(onError.mock.calls[0]![1]).toBe(epoch + 300_000);
  } finally {
    vi.useRealTimers();
    manager.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("reports success when a background retry recovers from a failed order", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-cert-retry-"));
  const fixture = testCertificate(directory, "abcdef.relay.test");
  const onSuccess = vi.fn();
  const manager = new AcmeCertificateManager({
    directory: NodePath.join(directory, "managed"),
    challenges: new HttpChallengeStore(),
    directoryUrl: "https://acme.invalid/directory",
    onSuccess,
  });
  using _account = vi
    .spyOn(Client.prototype, "createAccount")
    .mockResolvedValue({ status: "valid", orders: "https://acme.invalid/orders" });
  using _uri = vi
    .spyOn(Client.prototype, "getAccountUrl")
    .mockReturnValue("https://acme.invalid/acct/123");
  using _csr = vi.spyOn(crypto, "createCsr").mockResolvedValue([fixture.key, Buffer.from("csr")]);
  using issued = vi
    .spyOn(Client.prototype, "auto")
    .mockRejectedValueOnce(new Error("port 80 is closed"))
    .mockResolvedValue(fixture.cert.toString());
  vi.useFakeTimers();
  try {
    await expect(manager.getSecureContext("abcdef.relay.test")).rejects.toThrow(
      "port 80 is closed",
    );
    expect(onSuccess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(certificateRetryDelay(0));
    await expect(manager.getSecureContext("abcdef.relay.test")).resolves.toBeDefined();
    expect(issued).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledWith("abcdef.relay.test");
  } finally {
    manager.close();
    vi.useRealTimers();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("retryNow clears backoff and retries issuance immediately", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0code-cert-retrynow-"));
  const fixture = testCertificate(directory, "relay.test");
  const manager = new AcmeCertificateManager({
    directory: NodePath.join(directory, "managed"),
    challenges: new HttpChallengeStore(),
    directoryUrl: "https://acme.invalid/directory",
  });
  using _account = vi
    .spyOn(Client.prototype, "createAccount")
    .mockResolvedValue({ status: "valid", orders: "https://acme.invalid/orders" });
  using _uri = vi
    .spyOn(Client.prototype, "getAccountUrl")
    .mockReturnValue("https://acme.invalid/acct/123");
  using _csr = vi.spyOn(crypto, "createCsr").mockResolvedValue([fixture.key, Buffer.from("csr")]);
  using issued = vi
    .spyOn(Client.prototype, "auto")
    .mockRejectedValueOnce(new Error("port 80 is closed"))
    .mockResolvedValue(fixture.cert.toString());
  try {
    await expect(manager.getSecureContext("relay.test")).rejects.toThrow("port 80 is closed");
    await expect(manager.getSecureContext("relay.test")).rejects.toThrow("port 80 is closed");
    expect(issued).toHaveBeenCalledTimes(1);
    await expect(manager.retryNow("relay.test")).resolves.toBeDefined();
    expect(issued).toHaveBeenCalledTimes(2);
  } finally {
    manager.close();
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
