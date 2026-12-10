import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { expect, it } from "vite-plus/test";
import {
  enrollEnvironment,
  enrollmentFailureReason,
  generateEnvironmentKeyPair,
  HandshakeChallenge,
  signHandshake,
  verifyHandshake,
} from "./auth.ts";

it("binds authentication to relay, slug and fresh single-use nonce", () => {
  const keys = generateEnvironmentKeyPair();
  const challenge = new HandshakeChallenge("relay.test");
  const signature = signHandshake(keys.privateKey, "relay.test", "abcdef", challenge.nonce);
  expect(verifyHandshake(keys.publicKey, "other.test", "abcdef", challenge.nonce, signature)).toBe(
    false,
  );
  expect(verifyHandshake(keys.publicKey, "relay.test", "ghijkl", challenge.nonce, signature)).toBe(
    false,
  );
  expect(verifyHandshake(keys.publicKey, "relay.test", "abcdef", "other-nonce", signature)).toBe(
    false,
  );
  expect(challenge.verify(keys.publicKey, "abcdef", signature)).toBe(true);
  expect(challenge.verify(keys.publicKey, "abcdef", signature)).toBe(false);
  expect(new HandshakeChallenge("relay.test", 0).verify(keys.publicKey, "abcdef", signature)).toBe(
    false,
  );
  expect(
    verifyHandshake(
      generateEnvironmentKeyPair().publicKey,
      "relay.test",
      "abcdef",
      challenge.nonce,
      signature,
    ),
  ).toBe(false);
});

it("maps enrollment HTTP failures to the reason a person needs to see", () => {
  expect(enrollmentFailureReason(400, "token")).toBe("token");
  expect(enrollmentFailureReason(401, "token")).toBe("token");
  expect(enrollmentFailureReason(401, "account")).toBe("credentials");
  expect(enrollmentFailureReason(403, "account")).toBe("token");
  expect(enrollmentFailureReason(404, "token")).toBe("version");
  expect(enrollmentFailureReason(404, "account")).toBe("unconfigured");
  expect(enrollmentFailureReason(409, "account")).toBe("conflict");
  expect(enrollmentFailureReason(429, "account")).toBe("rate-limited");
  expect(enrollmentFailureReason(500, "account")).toBe("response");
});

it("keeps HTTPS enforcement inside enrollment, with loopback HTTP allowed", async () => {
  const keys = generateEnvironmentKeyPair();
  await expect(
    enrollEnvironment("http://example.com", "token", keys.publicKey),
  ).rejects.toMatchObject({ reason: "url" });
  await expect(
    enrollEnvironment("http://127.0.0.1:1", "token", keys.publicKey, undefined, { timeoutMs: 100 }),
  ).rejects.toMatchObject({ reason: "network" });
});

it("applies a total enrollment deadline when a relay trickles bytes", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    const timer = setInterval(() => response.write(" "), 20);
    response.once("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
  try {
    await expect(
      enrollEnvironment(
        `http://127.0.0.1:${address.port}`,
        "token",
        generateEnvironmentKeyPair().publicKey,
        undefined,
        { timeoutMs: 120 },
      ),
    ).rejects.toThrow("Timed out reaching the relay");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
