import { describe, expect, it } from "vite-plus/test";

import * as DateTime from "effect/DateTime";
import { canShareWithGuest, isMcpApprovalFor, shareableMcpUrl } from "./guestShare.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta, and respects the environment's Connect policy", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: {
          organization: "Example",
          lockedSettings: [],
          limits: { connect: false },
        },
      }),
    ).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: { organization: "Example", lockedSettings: [] },
      }),
    ).toBe(true);
  });
});

describe("sharing an MCP link", () => {
  it("shares only the HTTPS origin and prefers a public host to the connected route", () => {
    const resolve = (connectedHttpBaseUrl: string, relayOrigin: string | null = null) =>
      shareableMcpUrl({ entry: null, connectedHttpBaseUrl, relayOrigin });
    expect(resolve("https://mac.ts.net", "https://work.relay.test")).toBe(
      "https://work.relay.test/mcp",
    );
    expect(resolve("https://user:secret@mac.ts.net:8443/pair?token=x#key")).toBe(
      "https://mac.ts.net:8443/mcp",
    );
    for (const address of [
      "http://machine.test",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://0.0.0.0",
      "file:///tmp",
    ]) {
      expect(resolve(address)).toBeNull();
    }
  });

  it("refuses ordinary pairing, peer links and approval codes with a different level", () => {
    const approval = {
      id: "id",
      expiresAt: DateTime.makeUnsafe(0),
      credential: "READ-Q8RZ3NWD5KTC",
      access: "read-only",
    } as const;
    expect(isMcpApprovalFor(approval, "read-only")).toBe(true);
    expect(isMcpApprovalFor({ ...approval, purpose: "peer-link" }, "read-only")).toBe(false);
    expect(isMcpApprovalFor({ ...approval, credential: "Q8RZ3NWD5KTC" }, "read-only")).toBe(false);
    expect(isMcpApprovalFor({ ...approval, credential: "FULL-Q8RZ3NWD5KTC" }, "read-only")).toBe(
      false,
    );
    expect(isMcpApprovalFor({ ...approval, access: "full-access" }, "read-only")).toBe(false);
  });
});
