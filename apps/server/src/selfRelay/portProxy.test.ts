// @effect-diagnostics nodeBuiltinImport:off -- Native proxy integration exercises real HTTP and upgraded sockets.
import * as NodeNet from "node:net";
import * as NodeHttp from "node:http";
import * as NodeEvents from "node:events";
import type * as NodeTls from "node:tls";
import WebSocket, { WebSocketServer } from "ws";
import { expect, it, vi } from "vite-plus/test";
import { proxyHttpRequest, proxyUpgradeRequest, stripHopByHopHeaders } from "./loopbackProxy.ts";
import { createPortProxy } from "./portProxy.ts";
import { createPublicHttpServer } from "../tunnels/publicHttp.ts";

it("isolates forwarded origins, preserves app authentication, accepts WS token grants, and revokes live upgrades", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let valid = true;
  let requests = 0;
  const app = NodeHttp.createServer((req, res) => {
    requests++;
    if (req.url === "/stream") {
      res.write("first");
      return;
    }
    res.setHeader("set-cookie", ["app=ok; Path=/", "__Host-hhh-port=overwrite; Path=/; Secure"]);
    res.end(
      JSON.stringify({ cookie: req.headers.cookie, authorization: req.headers.authorization }),
    );
  });
  const upgrades = new WebSocketServer({ server: app });
  const proxy = createPortProxy({
    publicOrigin: async () => "https://abcdef.relay.test",
    authorize: async (_, token) => valid && token === "grant",
  });
  app.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const port = address.port;
  const origin = `https://${port}-abcdef.relay.test`;
  const listener = NodeNet.createServer();
  listener.on("connection", (socket) =>
    proxy.accept(socket as NodeTls.TLSSocket, { label: `${port}-abcdef`, port, kind: "tls" }),
  );
  listener.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(listener, "listening");
  const bound = listener.address();
  if (!bound || typeof bound === "string") throw new Error("Missing address");
  const request = (method: string, headers: NodeHttp.OutgoingHttpHeaders, path = "/") =>
    new Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const req = NodeHttp.request(
          { host: "127.0.0.1", port: bound.port, method, headers, path, agent: false },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString(),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      },
    );
  let ws: WebSocket | undefined;
  try {
    const headers = {
      cookie: "__Host-hhh-port=grant; app=session",
      authorization: "Bearer app-token",
      origin,
    };
    const success = await request("POST", headers);
    expect(success.status).toBe(200);
    expect(JSON.parse(success.body)).toEqual({
      cookie: "app=session",
      authorization: "Bearer app-token",
    });
    expect(success.headers["set-cookie"]).toEqual(["app=ok; Path=/"]);
    for (const malicious of ["https://other.relay.test", "null", "https://abcdef.relay.test"]) {
      expect((await request("POST", { ...headers, origin: malicious })).status).toBe(303);
    }
    expect(requests).toBe(1);
    const redirect = await request("GET", {}, "/.//elsewhere.test/x?t=grant");
    expect(redirect.status).toBe(303);
    expect(new URL(redirect.headers.location ?? "", origin).origin).toBe(origin);
    const rejected = new WebSocket(`ws://127.0.0.1:${bound.port}/`, {
      headers: { ...headers, origin: "https://other.relay.test" },
    });
    const status = new Promise<number>((resolve) =>
      rejected.once("unexpected-response", (_, res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
        rejected.terminate();
      }),
    );
    rejected.on("error", () => {});
    expect(await status).toBe(401);
    ws = new WebSocket(`ws://127.0.0.1:${bound.port}/?t=grant`, {
      headers: { origin, cookie: "app=session", authorization: "Bearer app-token" },
    });
    const upgraded = new Promise<NodeHttp.IncomingMessage>((resolve) =>
      ws!.once("upgrade", resolve),
    );
    const opened = NodeEvents.EventEmitter.once(ws, "open");
    expect((await upgraded).headers["set-cookie"]?.[0]).toContain("__Host-hhh-port=grant");
    await opened;
    const streaming = NodeHttp.get({
      host: "127.0.0.1",
      port: bound.port,
      path: "/stream",
      headers,
      agent: false,
    });
    const [stream] = (await NodeEvents.EventEmitter.once(streaming, "response")) as [
      NodeHttp.IncomingMessage,
    ];
    await NodeEvents.EventEmitter.once(stream, "data");
    stream.on("error", () => {});
    const streamClosed = new Promise((resolve) => stream.once("close", resolve));
    const closed = NodeEvents.EventEmitter.once(ws, "close");
    valid = false;
    await vi.advanceTimersByTimeAsync(1000);
    await closed;
    await streamClosed;
  } finally {
    ws?.terminate();
    proxy.close();
    upgrades.close();
    app.closeAllConnections();
    await Promise.all(
      [app, listener].map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
    vi.useRealTimers();
  }
});

it("answers 502 when a forwarded app sends a status no HTTP response can carry", async () => {
  const app = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end("HTTP/1.1 000 Unknown\r\nContent-Length: 0\r\n\r\n"));
  });
  app.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const onComplete = vi.fn();
  const front = NodeHttp.createServer((request, response) => {
    void proxyHttpRequest({
      request,
      response,
      port: address.port,
      path: "/",
      headers: {},
      transformResponseHeaders: () => ({}),
      onComplete,
    });
  });
  front.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(front, "listening");
  const bound = front.address();
  if (!bound || typeof bound === "string") throw new Error("Missing address");
  try {
    const request = NodeHttp.get({ host: "127.0.0.1", port: bound.port, agent: false });
    const [response] = (await NodeEvents.EventEmitter.once(request, "response")) as [
      NodeHttp.IncomingMessage,
    ];
    response.resume();
    expect(response.statusCode).toBe(502);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith({ status: 502, bytesOut: 0 });
  } finally {
    front.close();
    front.closeAllConnections();
    app.close();
  }
});

it("stops checking a visitor's access once their connection fails or closes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = NodeNet.createServer();
  app.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const port = address.port;
  // Nothing listens on the forwarded port any more.
  await new Promise<void>((resolve) => app.close(() => resolve()));

  const authorizing = Promise.withResolvers<void>();
  const granted = Promise.withResolvers<boolean>();
  const proxy = createPortProxy({
    publicOrigin: async () => "https://abcdef.relay.test",
    authorize: async (_, token) => {
      if (token === "grant") return true;
      authorizing.resolve();
      return granted.promise;
    },
  });
  const accepted: NodeNet.Socket[] = [];
  const listener = NodeNet.createServer((socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    proxy.accept(socket as NodeTls.TLSSocket, { label: `${port}-abcdef`, port, kind: "tls" });
  });
  listener.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(listener, "listening");
  const bound = listener.address();
  if (!bound || typeof bound === "string") throw new Error("Missing address");
  const connect = (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bound.port}/`, {
      headers: { cookie: `__Host-hhh-port=${token}`, origin: `https://${port}-abcdef.relay.test` },
    });
    ws.on("error", () => {});
    return ws;
  };
  try {
    const failed = connect("grant");
    const [, response] = (await NodeEvents.EventEmitter.once(failed, "unexpected-response")) as [
      unknown,
      NodeHttp.IncomingMessage,
    ];
    expect(response.statusCode).toBe(502);
    expect(vi.getTimerCount()).toBe(0);
    failed.terminate();

    const leaving = connect("slow");
    await authorizing.promise;
    const socket = accepted.at(-1)!;
    const closed = NodeEvents.EventEmitter.once(socket, "close");
    leaving.terminate();
    socket.destroy();
    await closed;
    granted.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    proxy.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    vi.useRealTimers();
  }
});

it.each([
  {
    name: "forwarded port",
    create: () =>
      createPortProxy({
        publicOrigin: async () => null,
        authorize: async () => false,
        headersTimeoutMs: 200,
      }),
  },
  {
    name: "public tunnel",
    create: () =>
      createPublicHttpServer({
        now: () => 0,
        ownPorts: () => new Set(),
        resolveExpectedHost: () => null,
        resolvePathTunnel: () => null,
        resolveSubdomainTunnel: () => null,
        isGloballyAllowed: () => true,
        validateLinkToken: () => false,
        recordVisit: () => {},
        headersTimeoutMs: 200,
      }),
  },
])("closes a $name connection whose request headers never finish", async ({ create }) => {
  const proxy = create();
  const listener = NodeNet.createServer((socket) =>
    proxy.accept(socket as NodeTls.TLSSocket, { label: "3000-abcdef", port: 3000, kind: "tls" }),
  );
  listener.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(listener, "listening");
  const bound = listener.address();
  if (!bound || typeof bound === "string") throw new Error("Missing address");
  const visitor = NodeNet.connect(bound.port, "127.0.0.1");
  try {
    visitor.resume();
    visitor.write("GET / HTTP/1.1\r\nHost: 3000-abcdef.relay.test\r\n");
    await NodeEvents.EventEmitter.once(visitor, "close");
  } finally {
    visitor.destroy();
    proxy.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

it("completes a proxied connection whose visitor left before the app was reached", async () => {
  const reached: NodeNet.Socket[] = [];
  const app = NodeNet.createServer((socket) => void reached.push(socket.on("error", () => {})));
  app.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const target = {
    port: address.port,
    path: "/",
    headers: {},
    transformResponseHeaders: () => ({}),
  };
  try {
    const request = new NodeHttp.IncomingMessage(new NodeNet.Socket());
    request.method = "GET";
    const response = new NodeHttp.ServerResponse(request);
    response.destroy();
    const onComplete = vi.fn();
    await proxyHttpRequest({ ...target, request, response, onComplete });
    expect(onComplete).toHaveBeenCalledOnce();

    const socket = new NodeNet.Socket();
    socket.destroy();
    const onClose = vi.fn();
    await proxyUpgradeRequest({ ...target, request, socket, head: Buffer.alloc(0), onClose });
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    for (const socket of reached) socket.destroy();
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

it.each([
  { name: "chunked", headers: { "transfer-encoding": "chunked" } },
  { name: "sized", headers: { connection: "close, content-length", "content-length": "5" } },
])("keeps a $name DELETE body inside its own request", async ({ headers }) => {
  const app = NodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => res.end(Buffer.concat(chunks)));
  });
  app.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(app, "listening");
  const address = app.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const front = NodeHttp.createServer((request, response) => {
    void proxyHttpRequest({
      request,
      response,
      port: address.port,
      path: "/",
      headers: stripHopByHopHeaders(request.headers),
      transformResponseHeaders: () => ({}),
    });
  });
  front.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(front, "listening");
  const bound = front.address();
  if (!bound || typeof bound === "string") throw new Error("Missing address");
  try {
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port: bound.port,
      method: "DELETE",
      headers,
      agent: false,
    });
    request.end("hello");
    const [response] = (await NodeEvents.EventEmitter.once(request, "response")) as [
      NodeHttp.IncomingMessage,
    ];
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("hello");
  } finally {
    front.close();
    front.closeAllConnections();
    app.close();
    app.closeAllConnections();
  }
});
