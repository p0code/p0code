import * as NodeHttps from "node:https";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { testCertificate } from "../../../packages/relay-tunnel/src/testing/certificate.ts";
import * as NodeHttp from "node:http";
import * as NodeEvents from "node:events";
import { expect, it } from "vite-plus/test";
import {
  challengeRouteProblem,
  healthProblem,
  localChallengeRouteProblem,
  localHealthProblem,
  proxyWildcardProblem,
} from "./doctor.ts";

it("checks HTTP-01 without following the proxy's Force SSL redirect", async () => {
  let mode = "redirect";
  const server = NodeHttp.createServer((request, response) => {
    if (!request.url?.startsWith("/.well-known/acme-challenge/")) {
      response.writeHead(500).end();
    } else if (mode === "redirect") {
      response.writeHead(301, { location: "/unexpected" }).end();
    } else {
      if (mode === "relay") response.setHeader("X-P0code-Relay", "http-01");
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  try {
    await NodeEvents.EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const check = () => challengeRouteProblem("127.0.0.1", address.port);
    expect(await check()).toContain("redirected (HTTP 301)");
    mode = "generic";
    expect(await check()).toContain("another service");
    mode = "relay";
    expect(await check()).toBeUndefined();
  } finally {
    server.close();
  }
});

it("distinguishes the relay from another HTTPS backend with the same certificate", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "doctor-"));
  const fixture = testCertificate(dir, "localhost");
  let mode = "other";
  const server = NodeHttps.createServer(fixture, (_request, response) => {
    if (mode !== "other") response.setHeader("X-P0code-Relay", "health");
    response.end(mode === "wrong-body" ? "no" : "ok\n");
  });
  try {
    server.listen(0, "localhost");
    await NodeEvents.EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const check = () =>
      healthProblem({
        relayHost: "localhost",
        httpPort: 80,
        tlsPort: address.port,
        certDir: dir,
        cert: fixture.certFile,
      });
    expect(await check()).toContain("TLS passthrough");
    mode = "wrong-body";
    expect(await check()).toContain("TLS passthrough");
    mode = "relay";
    expect(await check()).toBeUndefined();
  } finally {
    server.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

it("verifies wildcard reverse-proxy routing and certificates in behind-proxy mode", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "doctor-proxy-"));
  const fixture = testCertificate(dir, "localhost");
  let mode = "other";
  const server = NodeHttps.createServer(fixture, (_request, response) => {
    if (mode === "relay") {
      response.writeHead(502, { "X-P0code-Relay": "proxy" }).end();
    } else {
      response.writeHead(404).end();
    }
  });
  try {
    server.listen(0, "localhost");
    await NodeEvents.EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    expect(
      await proxyWildcardProblem("localhost", "relay.test", address.port, fixture.certFile),
    ).toContain("did not reach the relay");
    mode = "relay";
    expect(
      await proxyWildcardProblem("localhost", "relay.test", address.port, fixture.certFile),
    ).toBeUndefined();
  } finally {
    server.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

it("verifies local HTTPS, behind-proxy HTTP, and HTTP-01 listeners on loopback without DNS", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "doctor-local-"));
  const fixture = testCertificate(dir, "relay.test");
  const httpsServer = NodeHttps.createServer(fixture, (request, response) => {
    if (request.headers.host !== "relay.test") {
      response.writeHead(421).end();
      return;
    }
    response.setHeader("X-P0code-Relay", "health");
    response.end("ok\n");
  });
  const httpServer = NodeHttp.createServer((request, response) => {
    if (request.headers.host !== "relay.test") {
      response.writeHead(421).end();
      return;
    }
    if (request.url === "/healthz") {
      response.setHeader("X-P0code-Relay", "health");
      response.end("ok\n");
      return;
    }
    response.setHeader("X-P0code-Relay", "http-01");
    response.writeHead(404).end();
  });
  try {
    httpsServer.listen(0, "127.0.0.1");
    httpServer.listen(0, "127.0.0.1");
    await Promise.all([
      NodeEvents.EventEmitter.once(httpsServer, "listening"),
      NodeEvents.EventEmitter.once(httpServer, "listening"),
    ]);
    const tlsAddress = httpsServer.address();
    const httpAddress = httpServer.address();
    if (!tlsAddress || typeof tlsAddress === "string") throw new Error("Missing TLS port");
    if (!httpAddress || typeof httpAddress === "string") throw new Error("Missing HTTP port");
    expect(
      await localHealthProblem({
        relayHost: "relay.test",
        tlsPort: tlsAddress.port,
        cert: fixture.certFile,
      }),
    ).toBeUndefined();
    expect(
      await localHealthProblem({
        relayHost: "relay.test",
        httpPort: httpAddress.port,
        behindProxy: true,
      }),
    ).toBeUndefined();
    expect(await localChallengeRouteProblem("relay.test", httpAddress.port)).toBeUndefined();
  } finally {
    httpsServer.close();
    httpServer.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
