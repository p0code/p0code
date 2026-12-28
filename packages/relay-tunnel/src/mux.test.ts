import * as NodeEvents from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vite-plus/test";
import {
  BASE_WINDOW,
  isTunnelName,
  MAX_WINDOW,
  negotiateWindow,
  parseHostLabel,
  parseStreamLabel,
  StreamMultiplexer,
  type MultiplexerOptions,
  type MuxStream,
  websocketBytes,
} from "./mux.ts";
import { decodeFrame, encodeFrame, FrameType, type Frame } from "./codec.ts";

async function pair(
  maxStreams = 128,
  idleTimeoutMs?: MultiplexerOptions["idleTimeoutMs"],
  maxWindow?: number,
) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const accepted = NodeEvents.EventEmitter.once(server, "connection");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await NodeEvents.EventEmitter.once(ws, "open");
  const [peer] = (await accepted) as [WebSocket];
  const relay = new StreamMultiplexer(ws, {
    initiator: true,
    maxStreams,
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(maxWindow === undefined ? {} : { maxWindow }),
  });
  const env = new StreamMultiplexer(peer, {
    initiator: false,
    maxStreams,
    ...(maxWindow === undefined ? {} : { maxWindow }),
  });
  return {
    relay,
    env,
    peer,
    async close() {
      relay.close();
      env.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it("stalls a writer at its credit window while another stream progresses, then resumes without losing bytes", async () => {
  const connection = await pair();
  try {
    const incoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const stream = connection.relay.open({ label: "abcdef", kind: "tls" });
    const [receiver] = (await incoming) as [MuxStream];
    let received = 0;
    const fullWindow = new Promise<void>((resolve) =>
      connection.peer.on("message", (data) => {
        const frame = decodeFrame(websocketBytes(data));
        if (frame.type === FrameType.DATA && frame.streamId === stream.id) {
          received += frame.payload.length;
          if (received === 256 * 1024) resolve();
        }
      }),
    );
    let completed = false;
    const payload = Buffer.alloc(1024 * 1024, 0xab);
    const written = new Promise<void>((resolve, reject) =>
      stream.write(payload, (error) => {
        completed = true;
        if (error) reject(error);
        else resolve();
      }),
    );
    await fullWindow;
    expect(completed).toBe(false);
    const next = NodeEvents.EventEmitter.once(connection.env, "stream");
    const fast = connection.relay.open({ label: "ghijkl", kind: "tls" });
    const [fastPeer] = (await next) as [MuxStream];
    const fastData = NodeEvents.EventEmitter.once(fastPeer, "data");
    fast.end("unblocked");
    expect((await fastData)[0].toString()).toBe("unblocked");
    const chunks: Buffer[] = [];
    receiver.on("data", (bytes: Buffer) => chunks.push(bytes));
    const ended = NodeEvents.EventEmitter.once(receiver, "end");
    await written;
    stream.end();
    await ended;
    expect(Buffer.concat(chunks)).toEqual(payload);
    const response = NodeEvents.EventEmitter.once(stream, "data");
    receiver.end("after half-close");
    expect((await response)[0].toString()).toBe("after half-close");
  } finally {
    await connection.close();
  }
});

it("returns credit while a full buffer drains, and grows only a negotiated window that limits the reader", async () => {
  const connection = await pair(128, undefined, 1024 * 1024);
  try {
    // A long fixed round trip makes every consumed window count as window-limited.
    Object.defineProperty(connection.env, "roundTripMs", { get: () => 60_000, set: () => {} });
    const incoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const stream = connection.relay.open({ label: "abcdef", kind: "tls" });
    const [receiver] = (await incoming) as [MuxStream];
    let received = 0;
    let arrival: { bytes: number; resolve: () => void } | undefined;
    connection.peer.on("message", (data) => {
      const frame = decodeFrame(websocketBytes(data));
      if (frame.type !== FrameType.DATA) return;
      received += frame.payload.length;
      if (arrival && received >= arrival.bytes) arrival.resolve();
    });
    const arrived = (bytes: number) =>
      new Promise<void>((resolve) => {
        if (received >= bytes) resolve();
        else arrival = { bytes, resolve };
      });
    const consume = (bytes: number) => {
      for (let read = 0; read < bytes;) {
        const chunk = receiver.read(16 * 1024) as Buffer | null;
        if (!chunk) throw new Error("Buffer drained early");
        read += chunk.length;
      }
    };
    stream.write(Buffer.alloc(4 * 1024 * 1024));
    await arrived(256 * 1024);
    consume(64 * 1024);
    // 192 KiB is still buffered here; without early credit nothing more would arrive.
    await arrived(320 * 1024);
    expect(receiver.readableLength).toBe(256 * 1024);
    // One full window consumed: credit doubles, so 512 KiB can now sit unread.
    consume(192 * 1024);
    await arrived(768 * 1024);
    expect(receiver.readableLength).toBe(512 * 1024);
  } finally {
    await connection.close();
  }
});

it("negotiates the smaller window and keeps older peers at the base", () => {
  expect(negotiateWindow(undefined)).toBe(BASE_WINDOW);
  expect(negotiateWindow(1024 * 1024)).toBe(1024 * 1024);
  expect(negotiateWindow(2 ** 31)).toBe(MAX_WINDOW);
  expect(() => negotiateWindow(1024)).toThrow();
});

it("rejects environment-initiated streams and caps streams", async () => {
  const connection = await pair(1);
  try {
    expect(() => connection.env.open({ label: "abcdef", kind: "tls" })).toThrow();
    const incoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const stream = connection.relay.open({ label: "abcdef", kind: "tls" });
    const [receiver] = (await incoming) as [MuxStream];
    expect(() => connection.relay.open({ label: "ghijkl", kind: "tls" })).toThrow();
    const closed = new Promise<void>((resolve) => receiver.once("close", resolve));
    stream.destroy();
    await closed;
    expect(connection.env.streamCount).toBe(0);
  } finally {
    await connection.close();
  }
});

it("resets an excess stream and malformed stream credit without dropping its peers", async () => {
  const connection = await pair(1);
  try {
    const incoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const stream = connection.relay.open({ label: "abcdef", kind: "tls" });
    const [receiver] = (await incoming) as [MuxStream];
    const reset = new Promise<void>((resolve) => connection.peer.once("message", () => resolve()));
    connection.relay.send({
      type: FrameType.OPEN,
      streamId: 99,
      payload: Buffer.from(JSON.stringify({ label: "ghijkl", kind: "tls" })),
    });
    await reset;
    const data = NodeEvents.EventEmitter.once(receiver, "data");
    stream.write("still alive");
    expect((await data)[0].toString()).toBe("still alive");
    const closed = new Promise<void>((resolve) => receiver.once("close", resolve));
    connection.relay.send({
      type: FrameType.WINDOW,
      streamId: stream.id,
      payload: Buffer.from([0]),
    });
    await closed;
    const next = NodeEvents.EventEmitter.once(connection.env, "stream");
    // OPEN IDs remain monotonic even when a capacity reset was sent.
    connection.relay.send({
      type: FrameType.OPEN,
      streamId: 100,
      payload: Buffer.from(JSON.stringify({ label: "ghijkl", kind: "tls" })),
    });
    expect(((await next)[0] as MuxStream).id).toBe(100);
  } finally {
    await connection.close();
  }
});

it("isolates account pairing from visitor data and rejects peer requests without a target identity", async () => {
  const ws = Object.assign(new NodeEvents.EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: () => {},
    terminate: vi.fn(),
  });
  const onAccountPair = vi.fn(async () => "CODE");
  const mux = new StreamMultiplexer(ws as unknown as WebSocket, {
    initiator: false,
    onAccountPair,
  });
  const message = Buffer.from(
    JSON.stringify({
      type: "account-pair",
      id: 1,
      slug: "target",
      expectedEnvironmentId: null,
    }),
  );
  try {
    const incoming = NodeEvents.EventEmitter.once(mux, "stream");
    ws.emit(
      "message",
      encodeFrame({
        type: FrameType.OPEN,
        streamId: 1,
        payload: Buffer.from(JSON.stringify({ label: "target", kind: "http-proxy" })),
      }),
      true,
    );
    const [stream] = (await incoming) as [MuxStream];
    const data = NodeEvents.EventEmitter.once(stream, "data");
    ws.emit("message", encodeFrame({ type: FrameType.DATA, streamId: 1, payload: message }), true);
    expect((await data)[0]).toEqual(message);
    expect(onAccountPair).not.toHaveBeenCalled();
    ws.emit("message", message, false);
    expect(onAccountPair).toHaveBeenCalledExactlyOnceWith("target", null);
  } finally {
    mux.close();
  }

  const relay = new StreamMultiplexer(ws as unknown as WebSocket, {
    initiator: true,
    onAccountPair,
  });
  try {
    ws.terminate.mockClear();
    ws.emit("message", message, false);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(onAccountPair).toHaveBeenCalledTimes(1);
  } finally {
    relay.close();
  }
});

it("drops late pairing results rather than returning them to another caller", async () => {
  const ws = Object.assign(new NodeEvents.EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: () => {},
    terminate: () => {},
  });
  const mux = new StreamMultiplexer(ws as unknown as WebSocket, {
    initiator: true,
    onAccountPair: async () => null,
  });
  vi.useFakeTimers();
  try {
    const pairing = mux.accountPairing!;
    const first = pairing.request("target", null);
    vi.advanceTimersByTime(5000);
    expect(await first).toBeNull();
    const second = pairing.request("target", "env-1");
    const reply = (id: number, code: string) =>
      ws.emit(
        "message",
        Buffer.from(JSON.stringify({ type: "account-pair-result", id, code })),
        false,
      );
    reply(1, "STALE");
    reply(2, "FRESH");
    expect(await second).toBe("FRESH");
    const lost = pairing.request("target", null);
    mux.close();
    expect(await lost).toBeNull();
  } finally {
    vi.useRealTimers();
    mux.close();
  }
});

it("bounds the frames queued for a peer that sends without reading", async () => {
  const sent: Array<{ frame: Frame; written: () => void }> = [];
  const ws = Object.assign(new NodeEvents.EventEmitter(), {
    readyState: WebSocket.OPEN,
    terminated: false,
    send: (data: Buffer, _options: unknown, written: () => void) =>
      sent.push({ frame: decodeFrame(data), written }),
    terminate() {
      this.terminated = true;
    },
  });
  const mux = new StreamMultiplexer(ws as unknown as WebSocket, { initiator: true, maxStreams: 1 });
  const receive = (type: FrameType, streamId: number, payload = Buffer.alloc(0)) =>
    ws.emit("message", encodeFrame({ type, streamId, payload }), true);
  const of = (type: FrameType) => sent.filter((entry) => entry.frame.type === type);
  try {
    receive(FrameType.PING, 0);
    receive(FrameType.PING, 0);
    expect(of(FrameType.PONG)).toHaveLength(1);
    of(FrameType.PONG)[0]!.written();
    receive(FrameType.PING, 0);
    expect(of(FrameType.PONG)).toHaveLength(2);

    const stream = mux.open({ label: "abcdef", kind: "tls" });
    const resumed = NodeEvents.EventEmitter.once(stream, "resume");
    stream.on("data", () => {});
    await resumed;
    const half = Buffer.alloc(32 * 1024);
    for (let index = 0; index < 6; index++) receive(FrameType.DATA, stream.id, half);
    const credit = () => of(FrameType.WINDOW).map((entry) => entry.frame.payload.readUInt32BE());
    expect(credit()).toEqual([64 * 1024]);
    of(FrameType.WINDOW)[0]!.written();
    expect(credit()).toEqual([64 * 1024, 128 * 1024]);

    // Frames for streams that never existed are each answered with a reset, up to a limit.
    for (let id = 2; id < 2_000 && !ws.terminated; id++) receive(FrameType.DATA, id);
    expect(ws.terminated).toBe(true);
    expect(of(FrameType.CLOSE).length).toBeLessThan(1_100);
  } finally {
    mux.close();
  }
});

it("parses host labels: env slug, numeric port prefix, or a public tunnel name", () => {
  expect(parseHostLabel("abcdef")).toEqual({ slug: "abcdef" });
  expect(parseHostLabel("3000-abcdef")).toEqual({ slug: "abcdef", port: 3000 });
  expect(parseHostLabel("65535-abcdef")).toEqual({ slug: "abcdef", port: 65535 });
  expect(parseHostLabel("docs-abcdef")).toEqual({ slug: "abcdef", name: "docs" });
  expect(parseHostLabel("pub-abcdef")).toEqual({ slug: "abcdef", name: "pub" });
  expect(parseHostLabel("my-app-2-abcdef")).toEqual({ slug: "abcdef", name: "my-app-2" });
  expect(parseHostLabel("3d-abcdef")).toEqual({ slug: "abcdef", name: "3d" });
  for (const label of [
    "",
    "abc",
    "-abcdef",
    "0-abcdef",
    "0300-abcdef",
    "65536-abcdef",
    "docs--x-abcdef",
    "docs--abcdef",
    "Docs-abcdef",
    "docs_x-abcdef",
    "docs-1abcdef",
    `${"a".repeat(31)}-abcdef`,
  ])
    expect(parseHostLabel(label), label).toBeUndefined();
  expect(isTunnelName("a".repeat(30))).toBe(true);
  expect(isTunnelName("123")).toBe(false);
});

it("refuses stream labels whose port or name does not restate the label", () => {
  const parse = (value: object) => () => parseStreamLabel(Buffer.from(JSON.stringify(value)));
  expect(parse({ label: "docs-abcdef", kind: "tls", name: "docs" })()).toMatchObject({
    name: "docs",
  });
  expect(parse({ label: "docs-abcdef", kind: "tls" })).toThrow();
  expect(parse({ label: "docs-abcdef", kind: "tls", name: "other" })).toThrow();
  expect(parse({ label: "docs-abcdef", kind: "tls", port: 80 })).toThrow();
  expect(parse({ label: "80-abcdef", kind: "http" })).toThrow();
  expect(parse({ label: "80-abcdef", kind: "http", port: 80, name: "80" })).toThrow();
  expect(parse({ label: "abcdef", kind: "tls", name: "docs" })).toThrow();
  expect(parse({ label: "not a label", kind: "tls" })).toThrow();
});

it("exposes the open stream count and limit", async () => {
  const connection = await pair(3);
  try {
    expect(connection.relay.maxStreams).toBe(3);
    const incoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const stream = connection.relay.open({ label: "docs-abcdef", kind: "tls", name: "docs" });
    await incoming;
    expect(connection.relay.streamCount).toBe(1);
    expect(connection.env.streamCount).toBe(1);
    stream.destroy();
    expect(connection.relay.streamCount).toBe(0);
  } finally {
    await connection.close();
  }
});

it("reaps an idle visitor stream while the owner's own stream stays open", async () => {
  // Visitor streams (port/name labels) get a short idle timeout; the bare slug keeps the owner's.
  const connection = await pair(8, (metadata) => (metadata.name === undefined ? 5_000 : 100));
  try {
    const visitorIncoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const visitor = connection.relay.open({ label: "docs-abcdef", kind: "tls", name: "docs" });
    await visitorIncoming;
    const ownerIncoming = NodeEvents.EventEmitter.once(connection.env, "stream");
    const owner = connection.relay.open({ label: "abcdef", kind: "tls" });
    await ownerIncoming;
    await NodeEvents.EventEmitter.once(visitor, "close");
    expect(visitor.destroyed).toBe(true);
    expect(connection.relay.streamCount).toBe(1);
    expect(owner.destroyed).toBe(false);
  } finally {
    await connection.close();
  }
});
