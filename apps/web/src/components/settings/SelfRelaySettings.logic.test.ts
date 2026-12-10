import { describe, expect, it } from "vite-plus/test";
import {
  initialRelayLinkFormState,
  relayLinkFormReducer,
  relayLinkErrorMessage,
} from "./SelfRelaySettings.logic";

describe("relay account form", () => {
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
