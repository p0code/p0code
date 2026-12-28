import * as NodeStream from "node:stream";
import * as NodeEvents from "node:events";
import WebSocket, { type RawData } from "ws";
import { AccountPairing, type AccountPairHandler } from "./accountPairing.ts";
import { decodeFrame, encodeFrame, FrameType, type Frame } from "./codec.ts";

export interface StreamLabel {
  label: string;
  remoteAddr?: string;
  kind: "tls" | "http" | "http-proxy";
  /** Forwarded port, for `<port>-<envslug>` labels. */
  port?: number;
  /** Public tunnel name, for `<name>-<envslug>` labels. */
  name?: string;
}

/** What a hostname label means: `<envslug>`, `<port>-<envslug>` or `<name>-<envslug>`. */
export interface HostLabel {
  slug: string;
  port?: number;
  name?: string;
}

const ENV_SLUG = /^[a-z][a-z0-9]{5,31}$/;

/**
 * A public tunnel name: 1–30 lowercase letters, digits and single hyphens, not purely numeric
 * (numeric prefixes are forwarded ports). Double hyphens are refused so a label never looks
 * like an IDNA (`xn--`) label.
 */
export function isTunnelName(name: string): boolean {
  return name.length <= 30 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && !/^[0-9]+$/.test(name);
}

/**
 * Splits a hostname label at its last hyphen. Env slugs never contain hyphens, so the split is
 * unambiguous. Returns undefined for anything outside the grammar.
 */
export function parseHostLabel(label: string): HostLabel | undefined {
  if (label.length > 63) return undefined;
  const dash = label.lastIndexOf("-");
  const slug = label.slice(dash + 1);
  if (!ENV_SLUG.test(slug)) return undefined;
  if (dash < 0) return { slug };
  const prefix = label.slice(0, dash);
  if (/^[0-9]+$/.test(prefix)) {
    const port = Number(prefix);
    return /^[1-9][0-9]{0,4}$/.test(prefix) && port <= 65535 ? { slug, port } : undefined;
  }
  return isTunnelName(prefix) ? { slug, name: prefix } : undefined;
}

export function parseStreamLabel(bytes: Buffer): StreamLabel {
  const value: unknown = JSON.parse(bytes.toString());
  if (
    !value ||
    typeof value !== "object" ||
    !("label" in value) ||
    typeof value.label !== "string" ||
    !("kind" in value) ||
    (value.kind !== "tls" && value.kind !== "http" && value.kind !== "http-proxy")
  ) {
    throw new Error("Invalid stream label");
  }
  const parsed = parseHostLabel(value.label);
  if (!parsed) throw new Error("Invalid stream label");
  // `port` and `name` must restate what the label says, so consumers can trust either.
  if (("port" in value ? value.port : undefined) !== parsed.port) throw new Error("Invalid port");
  if (("name" in value ? value.name : undefined) !== parsed.name) throw new Error("Invalid name");
  if ("remoteAddr" in value && typeof value.remoteAddr !== "string")
    throw new Error("Invalid remote address");
  return value as StreamLabel;
}
export function websocketBytes(data: RawData): Buffer {
  return Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
}
/** Credit every stream starts with, and the most a peer without window negotiation accepts. */
export const BASE_WINDOW = 256 * 1024;
/** Largest per-stream window this build offers: about 40 MB/s at a 100 ms round trip. */
export const MAX_WINDOW = 4 * 1024 * 1024;
/** Window growth shared by a tunnel's streams. Bounds what readers that stall later can buffer. */
const GROWTH_BUDGET = 16 * 1024 * 1024;
/** Consumed bytes returned per WINDOW frame. Small enough that a slow reader still looks alive. */
const GRANT_SIZE = 64 * 1024;
const DATA_SIZE = 16 * 1024;

/** The window both ends accept, from the peer's handshake field (absent on older peers). */
export function negotiateWindow(peer: unknown): number {
  if (peer === undefined) return BASE_WINDOW;
  if (typeof peer !== "number" || !Number.isInteger(peer) || peer < BASE_WINDOW)
    throw new Error("Invalid stream window");
  return Math.min(peer, MAX_WINDOW);
}
type WriteCallback = (error?: Error | null) => void;

export class MuxStream extends NodeStream.Duplex {
  private credit = BASE_WINDOW;
  private receiveCredit = BASE_WINDOW;
  private receiveWindow = BASE_WINDOW;
  private epochBytes = 0;
  private epochAt = performance.now();
  private uncredited = 0;
  private creditDue = 0;
  private crediting = false;
  /** The peer has sent data on this stream, so an idle pause is a wait and not a dead peer. */
  replied = false;
  private pending: { bytes: Buffer; offset: number; callback: WriteCallback } | undefined;
  private peerFinished = false;
  private reset = false;
  readonly id: number;
  readonly metadata: StreamLabel;
  private readonly mux: StreamMultiplexer;
  constructor(id: number, metadata: StreamLabel, mux: StreamMultiplexer) {
    super({ allowHalfOpen: true, highWaterMark: DATA_SIZE });
    this.id = id;
    this.metadata = metadata;
    this.mux = mux;
    this.on("error", () => {});
  }
  override _read(): void {}
  // Node calls _read only once the buffer is nearly empty, which would stall the peer for a round
  // trip after every window. Crediting each read keeps data in flight while the buffer drains.
  override read(size?: number): unknown {
    const chunk: unknown = super.read(size);
    this.grant();
    return chunk;
  }
  private grant(): void {
    const consumed = this.uncredited - this.readableLength;
    if (consumed < GRANT_SIZE || this.peerFinished) return;
    this.uncredited -= consumed;
    this.creditDue += consumed + this.growth(consumed);
    this.sendCredit();
  }
  /**
   * Extra credit when a whole window was consumed in about one round trip: the window, not the
   * reader, is then the limit. Shorter spans would mistake a burst for speed and only add queueing.
   */
  private growth(consumed: number): number {
    this.epochBytes += consumed;
    if (this.epochBytes < this.receiveWindow) return 0;
    const now = performance.now();
    const limited = now - this.epochAt < this.mux.roundTripMs * 1.5;
    this.epochAt = now;
    this.epochBytes = 0;
    if (!limited) return 0;
    const grown = this.mux.reserveGrowth(this.receiveWindow);
    this.receiveWindow += grown;
    return grown;
  }
  /** One WINDOW at a time, so a peer that stops reading cannot queue one per small frame. */
  private sendCredit(): void {
    if (!this.creditDue || this.crediting || this.destroyed) return;
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32BE(this.creditDue);
    this.receiveCredit += this.creditDue;
    this.creditDue = 0;
    this.crediting = true;
    this.mux.send({ type: FrameType.WINDOW, streamId: this.id, payload: bytes }, () => {
      this.crediting = false;
      this.sendCredit();
    });
  }
  receive(bytes: Buffer): void {
    if (this.peerFinished || bytes.length > this.receiveCredit)
      throw new Error("Stream exceeded receive window");
    this.receiveCredit -= bytes.length;
    this.uncredited += bytes.length;
    this.push(bytes);
    this.grant();
  }
  addCredit(amount: number): void {
    if (!amount || this.credit + amount > this.mux.maxWindow)
      throw new Error("Invalid flow-control credit");
    this.credit += amount;
    this.flush();
  }
  override _write(bytes: Buffer, _encoding: BufferEncoding, callback: WriteCallback): void {
    this.pending = { bytes, offset: 0, callback };
    this.flush();
  }
  private sending = false;
  private flush(): void {
    const pending = this.pending;
    if (!pending || this.sending || this.destroyed) return;
    if (pending.offset === pending.bytes.length) {
      this.pending = undefined;
      pending.callback();
      return;
    }
    if (!this.credit) return;
    const length = Math.min(DATA_SIZE, this.credit, pending.bytes.length - pending.offset);
    const payload = pending.bytes.subarray(pending.offset, pending.offset + length);
    pending.offset += length;
    this.credit -= length;
    this.sending = true;
    this.mux.send({ type: FrameType.DATA, streamId: this.id, payload }, (error) => {
      this.sending = false;
      if (error) this.destroy(error);
      else this.flush();
    });
  }
  finishFromPeer(reset: boolean): void {
    if (reset) {
      this.reset = true;
      this.destroy(new Error("Peer reset stream"));
    } else {
      this.peerFinished = true;
      this.push(null);
    }
  }
  override _final(callback: WriteCallback): void {
    this.mux.send(
      { type: FrameType.CLOSE, streamId: this.id, payload: Buffer.from([0]) },
      callback,
    );
  }
  override _destroy(error: Error | null, callback: WriteCallback): void {
    if (!this.reset && !(this.peerFinished && this.writableFinished)) {
      this.mux.send({ type: FrameType.CLOSE, streamId: this.id, payload: Buffer.from([1]) });
    }
    const pending = this.pending;
    this.pending = undefined;
    pending?.callback(error ?? new Error("Stream closed"));
    this.mux.releaseGrowth(this.receiveWindow - BASE_WINDOW);
    this.mux.remove(this.id);
    callback(error);
  }
}

export interface MultiplexerOptions {
  onAccountPair?: AccountPairHandler;
  /** Only for clients that negotiated live peer discovery on the authenticated socket. */
  onPeers?: (payload: Buffer) => void;
  initiator: boolean;
  maxStreams?: number;
  /** Per-stream window agreed in the handshake. Streams stay at BASE_WINDOW without it. */
  maxWindow?: number;
  /**
   * Idle timeout per stream. A function receives the stream's label and whether the peer has sent
   * anything on it, so a caller can reap unanswered visitor streams sooner.
   */
  idleTimeoutMs?: number | ((metadata: StreamLabel, replied: boolean) => number);
}
export class StreamMultiplexer extends NodeEvents.EventEmitter {
  readonly accountPairing?: AccountPairing;
  private readonly streams = new Map<number, MuxStream>();
  private nextId = 1;
  private lastPeerId = 0;
  private closed = false;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private awaitingPong = false;
  private pingSentAt = 0;
  private growthLeft = GROWTH_BUDGET;
  /** Lowest round trip seen, so queueing under load does not inflate windows. */
  roundTripMs = 0;
  private pongPending = false;
  private pendingControl = 0;
  private readonly idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly ws: WebSocket;
  private readonly options: MultiplexerOptions;
  constructor(ws: WebSocket, options: MultiplexerOptions) {
    super();
    this.ws = ws;
    this.options = options;
    if (options.onAccountPair) {
      this.accountPairing = new AccountPairing(ws, options.initiator, options.onAccountPair);
    }
    ws.on("message", this.onMessage);
    ws.once("close", this.onClose);
    ws.on("error", this.onClose);
    this.heartbeat = setInterval(() => {
      if (this.awaitingPong) {
        ws.terminate();
        return;
      }
      this.ping();
    }, 30_000);
    this.heartbeat.unref();
    if (this.maxWindow > BASE_WINDOW) this.ping();
  }
  private ping(): void {
    this.awaitingPong = true;
    this.pingSentAt = performance.now();
    this.send({ type: FrameType.PING, streamId: 0, payload: Buffer.alloc(0) });
  }
  get maxWindow(): number {
    return this.options.maxWindow ?? BASE_WINDOW;
  }
  /** Doubles a window as far as the negotiated maximum and the tunnel's budget allow. */
  reserveGrowth(window: number): number {
    const amount = Math.min(window, this.maxWindow - window, this.growthLeft);
    this.growthLeft -= amount;
    return amount;
  }
  releaseGrowth(amount: number): void {
    this.growthLeft += amount;
  }
  /** Streams open right now, in either direction. */
  get streamCount(): number {
    return this.streams.size;
  }
  get maxStreams(): number {
    return this.options.maxStreams ?? 128;
  }
  open(metadata: StreamLabel): MuxStream {
    if (
      !this.options.initiator ||
      this.closed ||
      this.nextId > 0xffffffff ||
      this.streams.size >= this.maxStreams
    )
      throw new Error("Cannot open stream");
    const id = this.nextId++;
    const stream = this.create(id, metadata);
    this.send({
      type: FrameType.OPEN,
      streamId: id,
      payload: Buffer.from(JSON.stringify(metadata)),
    });
    return stream;
  }
  private create(id: number, metadata: StreamLabel): MuxStream {
    const stream = new MuxStream(id, metadata, this);
    this.streams.set(id, stream);
    this.touch(id);
    return stream;
  }
  /** Restarts the idle timer. `rearm` picks the timeout again after `replied` changed. */
  private touch(id: number, rearm = false): void {
    const prior = this.idleTimers.get(id);
    if (prior && !rearm) {
      prior.refresh();
      return;
    }
    clearTimeout(prior);
    const configured = this.options.idleTimeoutMs;
    const stream = this.streams.get(id);
    const timeout =
      typeof configured === "function"
        ? stream
          ? configured(stream.metadata, stream.replied)
          : 120_000
        : (configured ?? 120_000);
    const timer = setTimeout(() => this.streams.get(id)?.destroy(), timeout);
    timer.unref();
    this.idleTimers.set(id, timer);
  }
  remove(id: number): void {
    this.streams.delete(id);
    clearTimeout(this.idleTimers.get(id));
    this.idleTimers.delete(id);
  }
  send(frame: Frame, callback?: WriteCallback): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      callback?.(new Error("Tunnel closed"));
      return;
    }
    if (this.streams.has(frame.streamId)) this.touch(frame.streamId);
    // DATA already waits for each write. Other frames answer the peer, so a peer that keeps
    // sending without reading would otherwise grow this queue without limit.
    const control = frame.type !== FrameType.DATA;
    if (control && ++this.pendingControl > this.maxStreams * 8 + 1024) {
      callback?.(new Error("Tunnel peer is not reading"));
      this.close();
      return;
    }
    this.ws.send(encodeFrame(frame), { binary: true }, (error) => {
      if (control) this.pendingControl--;
      callback?.(error);
      if (error) this.close();
    });
  }
  private readonly onMessage = (data: RawData, binary: boolean): void => {
    try {
      if (!binary) {
        if (!this.accountPairing) throw new Error("Expected binary mux frame");
        return this.accountPairing.receive(websocketBytes(data));
      }
      const frame = decodeFrame(websocketBytes(data));
      if (frame.type === FrameType.PEERS) {
        if (frame.streamId || this.options.initiator || !this.options.onPeers)
          throw new Error("Unexpected relay peer discovery frame");
        return this.options.onPeers(frame.payload);
      }
      if (frame.type === FrameType.PING || frame.type === FrameType.PONG) {
        if (frame.streamId || frame.payload.length) throw new Error("Invalid ping/pong");
        if (frame.type === FrameType.PONG) {
          if (this.awaitingPong) {
            const sample = performance.now() - this.pingSentAt;
            this.roundTripMs = this.roundTripMs ? Math.min(this.roundTripMs, sample) : sample;
          }
          this.awaitingPong = false;
        } else if (!this.pongPending) {
          this.pongPending = true;
          this.send({ ...frame, type: FrameType.PONG }, () => {
            this.pongPending = false;
          });
        }
        return;
      }
      if (!frame.streamId) throw new Error("Invalid stream ID");
      if (frame.type === FrameType.OPEN) {
        if (this.options.initiator || frame.streamId <= this.lastPeerId)
          throw new Error("Invalid stream open");
        this.lastPeerId = frame.streamId;
        if (this.streams.size >= this.maxStreams) {
          this.send({ type: FrameType.CLOSE, streamId: frame.streamId, payload: Buffer.from([1]) });
          return;
        }
        try {
          this.emit("stream", this.create(frame.streamId, parseStreamLabel(frame.payload)));
        } catch {
          this.send({ type: FrameType.CLOSE, streamId: frame.streamId, payload: Buffer.from([1]) });
        }

        return;
      }
      const stream = this.streams.get(frame.streamId);
      // A reset can cross frames already in flight on the other side.
      if (!stream) {
        if (frame.type === FrameType.CLOSE) return;
        if (
          (frame.streamId >= this.nextId && this.options.initiator) ||
          (!this.options.initiator && frame.streamId > this.lastPeerId)
        )
          this.send({ type: FrameType.CLOSE, streamId: frame.streamId, payload: Buffer.from([1]) });
        return;
      }
      const firstReply = frame.type === FrameType.DATA && !stream.replied;
      if (firstReply) stream.replied = true;
      this.touch(frame.streamId, firstReply);
      try {
        switch (frame.type) {
          case FrameType.DATA:
            stream.receive(frame.payload);
            break;
          case FrameType.WINDOW:
            if (frame.payload.length !== 4) throw new Error("Invalid WINDOW");
            stream.addCredit(frame.payload.readUInt32BE());
            break;
          case FrameType.CLOSE:
            if (frame.payload.length !== 1 || (frame.payload[0] !== 0 && frame.payload[0] !== 1))
              throw new Error("Invalid CLOSE");
            stream.finishFromPeer(frame.payload[0] === 1);
            break;
        }
      } catch (error) {
        stream.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    } catch {
      this.close();
    }
  };
  private readonly onClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.accountPairing?.close();
    for (const stream of this.streams.values()) stream.destroy(new Error("Tunnel disconnected"));
    this.ws.off("message", this.onMessage);
    this.emit("close");
  };
  close(): void {
    this.onClose();
    this.ws.terminate();
  }
}
