import { expect, it } from "vite-plus/test";
import {
  describeRelayCertificateError,
  isDocumentationRelayHost,
  relayHostProblem,
} from "./startup.ts";

it("refuses the documentation placeholder but accepts real relay hostnames", () => {
  for (const host of [
    "relay.example.com",
    "EXAMPLE.com.",
    "example.com",
    "relay.example.net",
    "relay.example.org",
  ])
    expect(isDocumentationRelayHost(host)).toBe(true);
  for (const host of ["relay.mycompany.com", "myrelay.example.com.evil"])
    expect(isDocumentationRelayHost(host)).toBe(false);
  expect(relayHostProblem("relay.example.com")).toContain("placeholder");
  expect(relayHostProblem("a..b")).toContain("not a valid hostname");
  expect(relayHostProblem("relay.mycompany.com")).toBeUndefined();
});

it("turns an ACME failure into one actionable line with the retry time", () => {
  const retryAt = Date.parse("2026-01-01T00:10:00.000Z");
  expect(
    describeRelayCertificateError(
      new Error("DNS problem: NXDOMAIN looking up A for relay.test"),
      "relay.test",
      retryAt,
    ),
  ).toBe(
    "DNS for relay.test does not point here, so Let's Encrypt cannot validate it. Retrying at 2026-01-01T00:10:00.000Z.",
  );
  expect(
    describeRelayCertificateError(
      new Error("Fetching http://relay.test/.well-known/acme-challenge/token: Timeout"),
      "relay.test",
      retryAt,
    ),
  ).toContain("Forward TCP 80");
  expect(
    describeRelayCertificateError(
      new Error("too many failed authorizations recently"),
      "relay.test",
      retryAt,
    ),
  ).toContain("rate-limited");
});
