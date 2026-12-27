import { describe, expect, it } from "vite-plus/test";

import {
  buildGuestAppLink,
  buildPairingAppLink,
  readGuestAppLink,
  legacyPairingTokenRedirectLocation,
  readPairingAppLink,
  resolveRemotePairingTarget,
} from "./remote.ts";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("hands off only an HTTPS guest invite in the fragment, never a pairing or redirect URL", () => {
    const credential = "a".repeat(22) + "." + "b".repeat(22);
    const origin = "https://share.example.com:8443";
    const link = buildGuestAppLink(origin, credential)!;
    expect(link.split("#")[0]).toBe("p0code://guest");
    expect(readGuestAppLink(link)).toEqual({ origin, credential });
    expect(readPairingAppLink(link)).toBeNull();
    expect(readGuestAppLink(link.replace("#", "?"))).toBeNull();
    expect(readGuestAppLink(link.replace("guest#", "pair#"))).toBeNull();
    expect(readGuestAppLink(link + "&origin=https%3A%2F%2Fother.test")).toBeNull();
    expect(buildGuestAppLink(origin, "bad.token")).toBeNull();
    for (const badOrigin of [
      "http://share.test",
      "https://user:pass@share.test",
      "https://share.test/pair",
      "https://share.test?next=foo",
      "file:///tmp",
    ]) {
      expect(
        readGuestAppLink(link.replace(encodeURIComponent(origin), encodeURIComponent(badOrigin))),
      ).toBeNull();
    }
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("t3code://pair#")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("t3code:", "t3code-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink("t3code://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair#", "//pair/other#"))).toBeNull();
    expect(
      readPairingAppLink(`t3code://threads#pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair#pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });

  it("still reads app links that carry the payload in the query", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    expect(readPairingAppLink(`t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`)).toBe(
      pairingUrl,
    );
  });

  it("moves a legacy query token into the fragment for /pair only", () => {
    expect(
      legacyPairingTokenRedirectLocation(new URL("https://host.example.com/pair?token=ABC")),
    ).toBe("/pair#token=ABC");
    expect(
      legacyPairingTokenRedirectLocation(new URL("https://host.example.com/pair?label=Work#old")),
    ).toBeNull();
    expect(
      legacyPairingTokenRedirectLocation(new URL("https://host.example.com/other?token=ABC")),
    ).toBeNull();
  });
});
