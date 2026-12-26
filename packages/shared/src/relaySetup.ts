import type { SelfRelayStatus } from "@t3tools/contracts";

type RelaySetup = {
  readonly relayUrl: string;
  readonly token: string | null;
};

const invalid: RelaySetup = { relayUrl: "", token: null };

// Only the origin can enter relay settings. A setup link's fragment is a one-use credential.
export function parseRelaySetupInput(text: string): RelaySetup {
  const trimmed = text.trim();
  if (!trimmed || /[\s\\]/u.test(trimmed)) return invalid;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search
    )
      return invalid;
    if (!url.hash) return { relayUrl: url.origin, token: null };
    const token = /^#enroll=([A-Za-z0-9_-]+)$/u.exec(url.hash)?.[1];
    return token ? { relayUrl: url.origin, token } : invalid;
  } catch {
    return invalid;
  }
}

type RelayHealth = Pick<SelfRelayStatus, "linked" | "connected" | "certificate" | "problem">;

// A reverse proxy can still misroute the public wildcard. This only checks the machine's tunnel.
export function relayWorking(status: RelayHealth): boolean {
  return status.linked && status.connected && status.certificate === "ready" && !status.problem;
}
