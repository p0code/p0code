import { expect, it } from "vite-plus/test";
import {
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
  expect(enrollmentFailureReason(409, "account")).toBe("conflict");
  expect(enrollmentFailureReason(429, "account")).toBe("rate-limited");
  expect(enrollmentFailureReason(500, "account")).toBe("response");
});
