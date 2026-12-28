import WebSocket from "ws";

export type AccountPairHandler = (
  slug: string,
  expectedEnvironmentId: string | null,
) => Promise<string | null>;

function validTarget(slug: unknown, expectedEnvironmentId: unknown, fromRelay: boolean) {
  return (
    typeof slug === "string" &&
    /^[a-z][a-z0-9]{5,31}$/.test(slug) &&
    ((fromRelay && expectedEnvironmentId === null) ||
      (typeof expectedEnvironmentId === "string" && /^[!-~]{1,256}$/.test(expectedEnvironmentId)))
  );
}

function validCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

/**
 * Negotiated text messages on the authenticated socket only. All visitor traffic is enclosed in
 * binary mux frames, even when a visitor sends exactly this JSON to a forwarded HTTP or WS port.
 * Each direction allows a single outstanding request, with strictly increasing ids per tunnel.
 */
export class AccountPairing {
  private readonly ws: WebSocket;
  private readonly relay: boolean;
  private readonly handle: AccountPairHandler;
  private nextId = 1;
  private pending: { id: number; finish: (code: string | null) => void } | undefined;
  private lastPeerId = 0;
  private handling = false;
  private closed = false;
  private readonly received: number[] = [];
  private readonly sent: number[] = [];

  constructor(ws: WebSocket, relay: boolean, handle: AccountPairHandler) {
    this.ws = ws;
    this.relay = relay;
    this.handle = handle;
  }

  private allow(recent: number[]): boolean {
    const now = performance.now();
    while (recent.length && now - recent[0]! >= 60_000) recent.shift();
    if (recent.length >= 6) return false;
    recent.push(now);
    return true;
  }

  private send(frame: object): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > 1024 * 1024) return;
    this.ws.send(JSON.stringify(frame), { binary: false }, (error) => {
      if (error) this.ws.terminate();
    });
  }

  async request(slug: string, expectedEnvironmentId: string | null): Promise<string | null> {
    if (
      this.closed ||
      this.pending ||
      !validTarget(slug, expectedEnvironmentId, this.relay) ||
      !this.allow(this.sent)
    )
      return null;
    const id = this.nextId++;
    return new Promise((resolve) => {
      // Leave time on the requesting machine for the second hop through the relay.
      const timeout = setTimeout(() => finish(null), this.relay ? 5_000 : 8_000);
      const finish = (code: string | null) => {
        clearTimeout(timeout);
        this.pending = undefined;
        resolve(code);
      };
      this.pending = { id, finish };
      this.send({ type: "account-pair", id, slug, expectedEnvironmentId });
    });
  }

  receive(data: Buffer): void {
    if (data.length > 2048) throw new Error("Oversized account pairing message");
    const frame: unknown = JSON.parse(data.toString());
    if (
      !frame ||
      typeof frame !== "object" ||
      !("type" in frame) ||
      !("id" in frame) ||
      typeof frame.id !== "number" ||
      !Number.isSafeInteger(frame.id) ||
      frame.id <= 0
    ) {
      throw new Error("Invalid account pairing message");
    }
    const { id } = frame;
    if (frame.type === "account-pair-result") {
      if (this.pending?.id === id) {
        this.pending.finish("code" in frame && validCode(frame.code) ? frame.code : null);
      }
      return;
    }
    if (
      frame.type !== "account-pair" ||
      id <= this.lastPeerId ||
      !("slug" in frame) ||
      typeof frame.slug !== "string" ||
      !("expectedEnvironmentId" in frame) ||
      !(frame.expectedEnvironmentId === null || typeof frame.expectedEnvironmentId === "string") ||
      !validTarget(frame.slug, frame.expectedEnvironmentId, !this.relay)
    ) {
      throw new Error("Invalid account pairing request");
    }
    this.lastPeerId = id;
    // Bound work both at the relay (per requesting peer) and on the target (all callers combined).
    if (this.handling || !this.allow(this.received)) {
      this.send({ type: "account-pair-result", id, code: null });
      return;
    }
    this.handling = true;
    void this.reply(id, frame.slug, frame.expectedEnvironmentId);
  }

  private async reply(id: number, slug: string, expectedEnvironmentId: string | null) {
    let code: string | null = null;
    try {
      code = await this.handle(slug, expectedEnvironmentId);
    } catch {
      // A handler failure must not leak pairing details or close unrelated visitor streams.
    }
    this.handling = false;
    this.send({ type: "account-pair-result", id, code: validCode(code) ? code : null });
  }

  close(): void {
    this.closed = true;
    this.pending?.finish(null);
  }
}
