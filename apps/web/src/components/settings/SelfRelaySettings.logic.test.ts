import { describe, expect, it } from "vite-plus/test";
import {
  initialRelayLinkFormState,
  parseRelaySetupInput,
  relayRemedy,
  relayTlsMode,
  relayWorking,
  relayLinkFormReducer,
  relayLinkErrorMessage,
} from "./SelfRelaySettings.logic";

describe("relay account form", () => {
  it("keeps the setup secret out of the relay address and rejects malformed links", () => {
    expect(parseRelaySetupInput(" Relay.Test:8443 ")).toEqual({
      relayUrl: "https://relay.test:8443",
      token: null,
    });
    expect(parseRelaySetupInput("https://relay.test/#enroll=a-b_c")).toEqual({
      relayUrl: "https://relay.test",
      token: "a-b_c",
    });
    expect(parseRelaySetupInput("http://localhost:8080/").relayUrl).toBe("http://localhost:8080");
    for (const value of [
      "https://relay.test/?enroll=secret",
      "https://relay.test/#enroll=",
      "https://name@relay.test/#enroll=secret",
      "http://relay.test/#enroll=secret",
      "https://relay.test/pair#token=secret",
      "not a host/#enroll=secret",
    ]) {
      expect(parseRelaySetupInput(value)).toEqual({ relayUrl: "", token: null });
    }
  });

  it("only reports a working relay for a linked, connected tunnel with HTTPS ready", () => {
    const ready = { linked: true, connected: true, certificate: "ready", problem: null } as const;
    expect(relayWorking(ready)).toBe(true);
    expect(relayWorking({ ...ready, linked: false })).toBe(false);
    expect(relayWorking({ ...ready, connected: false })).toBe(false);
    expect(relayWorking({ ...ready, certificate: "pending" })).toBe(false);
    expect(relayWorking({ ...ready, certificate: "error" })).toBe(false);
    expect(relayWorking({ ...ready, problem: "Reconnecting" })).toBe(false);
  });
  it("claims a TLS mode only when the server gives evidence for it", () => {
    const status = { linked: true, acmeAccountUri: null };
    expect(relayTlsMode(status)).toBe(null);
    expect(relayTlsMode({ ...status, acmeAccountUri: "https://acme.test/1" })).toBe("end-to-end");
    expect(relayTlsMode({ ...status, behindProxy: true })).toBe("proxy");
    expect(relayTlsMode({ ...status, behindProxy: false })).toBe("end-to-end");
  });
  it.each([
    ["DNS for a.relay.test does not point at the relay, so it cannot be issued.", /wildcard DNS/],
    ["Port 80 for a.relay.test is not reachable through the relay.", /Open port 80/],
    ["Let's Encrypt rate-limited a.relay.test.", /Nothing to change/],
    ["Link the relay again to switch back to end-to-end TLS.", /Choose Link again/],
    [null, /ports 80 and 443/],
  ])("gives a remedy for the certificate problem %s", (problem, remedy) => {
    const status = {
      slug: "a",
      linked: true,
      connected: true,
      relayUrl: "https://relay.test",
      publicOrigin: "https://a.relay.test",
      certificate: "error",
      problem,
      acmeAccountUri: null,
      caaRecords: [],
      publicHosts: false,
      publicDomain: null,
      ports: [],
    } as const;
    expect(relayRemedy(status)).toMatch(remedy);
  });
  it("clears errors while pending and finishes successfully", () => {
    const failed = relayLinkFormReducer(initialRelayLinkFormState, {
      type: "failure",
      error: "Wrong username or password",
    });
    const pending = relayLinkFormReducer(failed, { type: "start" });
    expect(pending).toEqual({ advanced: false, pending: true, error: null });
    expect(relayLinkFormReducer(pending, { type: "toggle" })).toBe(pending);
    expect(relayLinkFormReducer(pending, { type: "success" })).toEqual(initialRelayLinkFormState);
  });
  it("shows a wrong-password error and clears it when switching to advanced enrollment", () => {
    const error = relayLinkErrorMessage(new Error("Wrong username or password"));
    const failed = relayLinkFormReducer(
      { ...initialRelayLinkFormState, pending: true },
      { type: "failure", error },
    );
    expect(failed).toEqual({
      advanced: false,
      pending: false,
      error: "Wrong username or password",
    });
    const advanced = relayLinkFormReducer(failed, { type: "toggle" });
    expect(advanced).toEqual({ advanced: true, pending: false, error: null });
    expect(relayLinkFormReducer(advanced, { type: "toggle" })).toEqual(initialRelayLinkFormState);
    expect(relayLinkErrorMessage(new Error("unexpected secret-password"))).toBe(
      "Could not link the relay. Check your relay settings and try again.",
    );
  });
  it.each([
    [
      "The URL does not point at this relay. Use the relay's public HTTPS origin.",
      "The URL does not point at this relay. Use the relay's public HTTPS origin.",
    ],
    [
      "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).",
      "The relay has no account yet, or does not support account sign-in. Run `hhh-relay user add` on the relay (and update it if needed).",
    ],
    [
      "TLS verification failed for the relay. If it uses a private CA, add that CA with T3CODE_RELAY_CA_CERT; otherwise check the relay certificate.",
      "TLS verification failed for the relay. If it uses a private CA, add that CA with T3CODE_RELAY_CA_CERT; otherwise check the relay certificate.",
    ],
    [
      "Port 443 is not speaking TLS. Check the relay URL and that no proxy is intercepting HTTPS.",
      "Port 443 is not speaking TLS. Check the relay URL and that no proxy is intercepting HTTPS.",
    ],
    [
      "The enrollment token is invalid or expired. Create a new one on the relay.",
      "The enrollment token is invalid or expired. Create a new one on the relay.",
    ],
    [
      "The relay is running an older or incompatible version. Update it and try again.",
      "The relay is running an older or incompatible version. Update it and try again.",
    ],
    [
      "Too many attempts. Wait a minute and try again.",
      "Too many attempts. Wait a minute and try again.",
    ],
  ])("maps %s to a specific message", (message, expected) => {
    expect(relayLinkErrorMessage(new Error(message))).toBe(expected);
  });
});
