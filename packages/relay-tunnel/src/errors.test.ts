import { expect, it } from "vite-plus/test";
import { certificateRetryDelay, classifyCertificateFailure } from "./errors.ts";

it("classifies the ACME failure text that setup mistakes produce", () => {
  expect(
    classifyCertificateFailure(
      "DNS problem: NXDOMAIN looking up A for relay.example.net - check that a DNS record exists for this domain",
    ),
  ).toBe("dns");
  expect(
    classifyCertificateFailure(
      "Fetching http://relay.example.net/.well-known/acme-challenge/token: Timeout during connect (likely firewall problem)",
    ),
  ).toBe("port80");
  expect(
    classifyCertificateFailure(
      "Error creating new order :: too many failed authorizations recently: see https://letsencrypt.org/docs/rate-limits/",
    ),
  ).toBe("rate-limited");
  expect(classifyCertificateFailure("unable to verify the first certificate")).toBe("tls");
  expect(classifyCertificateFailure("Error finalizing order")).toBe("unknown");
});

it("backs off exponentially and caps a failed certificate order", () => {
  expect(Array.from({ length: 6 }, (_, attempt) => certificateRetryDelay(attempt))).toEqual([
    300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000,
  ]);
});
