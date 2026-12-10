import { expect, it } from "vite-plus/test";
import { describeRelayCertificateError, describeRelayConnectionError } from "./errors.ts";

it("explains a tunnel failure in terms its owner can act on", () => {
  const relayUrl = "https://relay.test";
  expect(
    describeRelayConnectionError(
      Object.assign(new Error("getaddrinfo ENOTFOUND relay.test"), { code: "ENOTFOUND" }),
      relayUrl,
    ),
  ).toContain("DNS for relay.test");
  expect(describeRelayConnectionError(new Error("self-signed certificate"), relayUrl)).toContain(
    "T3CODE_RELAY_CA_CERT",
  );
  expect(
    describeRelayConnectionError(new Error("Unexpected server response: 401"), relayUrl),
  ).toContain("new enrollment token");
  expect(
    describeRelayConnectionError(new Error("Unexpected server response: 404"), relayUrl),
  ).toContain("Update the relay");
});

it("explains a certificate failure and when it retries", () => {
  const retryAt = Date.parse("2026-01-01T00:10:00.000Z");
  expect(
    describeRelayCertificateError(
      new Error("DNS problem: NXDOMAIN looking up A for abcdef.relay.test"),
      "abcdef.relay.test",
      retryAt,
    ),
  ).toContain("Retrying at 2026-01-01T00:10:00.000Z");
  expect(
    describeRelayCertificateError(
      new Error("Time out during connect (likely firewall problem)"),
      "abcdef.relay.test",
    ),
  ).toContain("Port 80");
  expect(
    describeRelayCertificateError(
      new Error("too many failed authorizations recently"),
      "abcdef.relay.test",
    ),
  ).toContain("rate-limited");
});
