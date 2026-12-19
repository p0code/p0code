import * as NodeHttp from "node:http";
import * as NodeEvents from "node:events";
import { expect, it } from "vite-plus/test";
import { challengeRouteProblem } from "./doctor.ts";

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
