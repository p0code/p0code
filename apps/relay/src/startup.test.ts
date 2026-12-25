import { expect, it } from "vite-plus/test";
import {
  describeRelayCertificateError,
  dnsRetryDelay,
  isDocumentationRelayHost,
  parseDeployOrigins,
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

it("retries missing DNS quickly with a 60s cap", () => {
  expect(dnsRetryDelay(0)).toBe(10_000);
  expect(dnsRetryDelay(1)).toBe(20_000);
  expect(dnsRetryDelay(2)).toBe(40_000);
  expect(dnsRetryDelay(3)).toBe(60_000);
  expect(dnsRetryDelay(10)).toBe(60_000);
});

it("parses and normalizes comma-separated HTTPS deploy origins while rejecting paths and tokens", () => {
  expect(parseDeployOrigins("")).toEqual([]);
  expect(parseDeployOrigins("HTTPS://Panel.Example.Org/, https://build.example.org:8443")).toEqual([
    "https://panel.example.org",
    "https://build.example.org:8443",
  ]);
  expect(parseDeployOrigins("https://panel.example.org:443")).toEqual([
    "https://panel.example.org",
  ]);
  for (const invalid of [
    "http://panel.example.org",
    "https://panel.example.org/connect",
    "https://panel.example.org?token=abc",
    "https://panel.example.org#token=abc",
    "https://user:pass@panel.example.org",
  ]) {
    expect(() => parseDeployOrigins(invalid)).toThrow("HTTPS origins");
  }
});
