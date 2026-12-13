// @effect-diagnostics nodeBuiltinImport:off -- Builds a project folder in a temp directory to pack.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { contextFiles, isIgnored, packContext, parseIgnoreLine } from "./pack.ts";
import { makeP0ServerDeployProvider, parseConnection } from "./provider.ts";

const ACCOUNT = { accountId: "server-1" };
const TOKEN = "p0s_token_abcdefghijklmnop";
const LINE = `https://p0s.example.com/#token=${TOKEN}`;

const tempProject = async (files: Record<string, string>) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "p0server-pack-"));
  for (const [file, contents] of Object.entries(files)) {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(root, file), contents);
  }
  return root;
};

/** File names in a gzipped tar, read from its 512-byte headers. */
const tarNames = (archive: Uint8Array): string[] => {
  const tar = NodeZlib.gunzipSync(archive);
  const names: string[] = [];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar
      .subarray(offset, offset + 100)
      .toString("utf8")
      .replace(/\0.*$/s, "");
    if (name === "") break;
    const size = Number.parseInt(tar.subarray(offset + 124, offset + 136).toString("utf8"), 8);
    names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
};

describe("parseConnection", () => {
  it("reads the line p0s connect prints and the spaced form", () => {
    assert.deepStrictEqual(parseConnection(` ${LINE} `), {
      url: "https://p0s.example.com",
      token: TOKEN,
    });
    assert.deepStrictEqual(parseConnection(`https://p0s.example.com ${TOKEN}`), {
      url: "https://p0s.example.com",
      token: TOKEN,
    });
  });

  it("refuses plain http off this machine, and a missing token", () => {
    assert.strictEqual(parseConnection(`http://p0s.example.com/#token=${TOKEN}`), null);
    assert.strictEqual(parseConnection("https://p0s.example.com"), null);
    assert.strictEqual(parseConnection("not a url"), null);
    assert.isNotNull(parseConnection(`http://127.0.0.1:8080/#token=${TOKEN}`));
  });
});

describe("packing", () => {
  it("reads .dockerignore the way Docker does", () => {
    const ignored = (text: string, path: string) =>
      isIgnored(
        text.split("\n").flatMap((line) => parseIgnoreLine(line) ?? []),
        path,
      );
    // Anchored at the root, unlike .gitignore.
    assert.isTrue(ignored("node_modules", "node_modules/x/index.js"));
    assert.isFalse(ignored("node_modules", "packages/a/node_modules/x.js"));
    assert.isTrue(ignored("./dist/", "dist/app.js"));
    assert.isTrue(ignored("**/*.log", "a/b/debug.log"));
    assert.isFalse(ignored("*.md", "docs/readme.md"));
    // The last matching rule wins, so `!` brings files back from an ignored folder.
    assert.isFalse(ignored("*\n!src/**", "src/a/index.js"));
    assert.isFalse(ignored("*\n!src", "src/index.js"));
    assert.isTrue(ignored("*\n!src/**", "README.md"));
    assert.isTrue(ignored("docs\n!docs/keep.md\ndocs/keep.md", "docs/keep.md"));
    // Escapes, classes and paths as Docker reads them.
    assert.isTrue(ignored("\\*.txt", "*.txt"));
    assert.isFalse(ignored("\\*.txt", "a.txt"));
    assert.isFalse(ignored("secret\\?.txt", "secretX.txt"));
    assert.isTrue(ignored("[!x].log", "!.log"));
    assert.isFalse(ignored("[!x].log", "a.log"));
    assert.isTrue(ignored("foo/../.env", ".env"));
    assert.isTrue(ignored("a//b/./c/", "a/b/c/d"));
    assert.isTrue(ignored("*\n!../.env", ".env"));
    assert.isTrue(ignored("/../.env", ".env"));
    assert.isFalse(ignored("../.env", ".env"));
    assert.isTrue(ignored("[\\]]x", "]x"));
    assert.isNull(parseIgnoreLine("# comment"));
  });

  it("leaves out ignored files but always keeps the Dockerfile", async () => {
    const root = await tempProject({
      "package.json": "{}",
      "src/index.js": "",
      ".env": "SECRET=1",
      "node_modules/x/index.js": "",
      "packages/a/node_modules/kept.js": "",
      ".p0code/Dockerfile": "FROM node",
      ".p0code/Dockerfile.dockerignore": ".git\n.env\nnode_modules\n.p0code\n",
      ".dockerignore": "src\n",
    });
    const files = await contextFiles(root, ".p0code/Dockerfile");
    // The Dockerfile's own ignore file wins over the root one, so src/ stays.
    assert.deepStrictEqual(files, [
      ".dockerignore",
      ".p0code/Dockerfile",
      "package.json",
      "packages/a/node_modules/kept.js",
      "src/index.js",
    ]);
    assert.deepStrictEqual(tarNames(await packContext(root, ".p0code/Dockerfile")), files);
  });

  it("walks into an ignored folder when a ! rule keeps something there", async () => {
    const root = await tempProject({
      Dockerfile: "FROM node",
      ".env": "SECRET=1",
      "src/index.js": "",
      "src/lib/util.js": "",
      "node_modules/x/index.js": "",
      ".dockerignore": "*\n!src/**\n",
    });
    assert.deepStrictEqual(await contextFiles(root, "Dockerfile"), [
      "Dockerfile",
      "src/index.js",
      "src/lib/util.js",
    ]);
  });
});

const fakeServer = () => {
  const requests: Array<{ method: string; url: URL; headers: Record<string, string> }> = [];
  let build: Record<string, unknown> = {
    image: "p0s-build/web:1",
    name: "web",
    state: "building",
    output: "step 1",
  };
  let app = { name: "web", image: "p0s-build/web:1", state: "running", health: "none", url: "" };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers[key.toLowerCase()] = value;
      }
      requests.push({ method: request.method, url, headers });
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      if (headers.authorization !== `Bearer ${TOKEN}`) {
        return reply(401, { message: "authentication required" });
      }
      if (url.pathname === "/api/deploy/docker/apps" && request.method === "GET") {
        return reply(200, {
          engine: { available: true, version: "27.0", message: null },
          apps: [app],
        });
      }
      if (url.pathname === "/api/deploy/docker/builds") {
        return request.method === "POST"
          ? reply(202, { ...build, state: "queued" })
          : reply(200, build);
      }
      if (url.pathname === "/api/deploy/docker/apps/web") return reply(200, { app });
      if (url.pathname === "/api/deploy/docker/apps/web/logs") {
        return reply(200, { lines: ["listening on 3000"], truncated: false });
      }
      return reply(404, { message: "app not found" });
    }),
  );
  return {
    layer: Layer.mergeAll(NodeServices.layer, Layer.succeed(HttpClient.HttpClient, client)),
    requests,
    setBuild: (next: Record<string, unknown>) => void (build = next),
    setApp: (next: typeof app) => void (app = next),
  };
};

const fakeStorage = () => {
  const stored = new Map<string, string>();
  const storage: DeployProviderStorage = {
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(stored.get(key))),
    set: (key, value) => Effect.sync(() => void stored.set(key, value)),
    remove: (key) => Effect.sync(() => void stored.delete(key)),
  };
  return { storage, stored };
};

describe("p0server provider", () => {
  it.effect("links, uploads the project, then follows the build to the live app", () => {
    const server = fakeServer();
    const { storage, stored } = fakeStorage();
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      const refused = yield* provider
        .link({ account: ACCOUNT, token: `https://p0s.example.com/#token=wrong` })
        .pipe(Effect.flip);
      assert.include(refused.message, "refused the token");
      assert.notInclude(refused.message, "wrong");

      const linked = yield* provider.link({ account: ACCOUNT, token: LINE });
      assert.deepStrictEqual(linked, { _tag: "linked", accountLabel: "p0s.example.com" });
      assert.strictEqual(stored.size, 1);

      const root = yield* Effect.promise(() =>
        tempProject({ Dockerfile: "FROM nginx", "index.html": "hi" }),
      );
      const result = yield* provider.deploy({
        account: ACCOUNT,
        target: { kind: "docker-app", id: "web" },
        source: { kind: "local-build", projectRoot: root },
        environment: "production",
        envVars: { API_KEY: "value" },
      });
      assert.strictEqual(result.deploymentId, "p0s-build/web:1");
      const upload = server.requests.find((request) => request.method === "POST");
      assert.strictEqual(upload?.url.searchParams.get("name"), "web");
      assert.strictEqual(upload?.url.searchParams.get("dockerfile"), "Dockerfile");
      assert.deepStrictEqual(
        JSON.parse(Buffer.from(upload?.headers["x-deploy-env"] ?? "", "base64").toString()),
        { API_KEY: "value" },
      );

      const status = (deploymentId = "p0s-build/web:1") =>
        provider.deploymentStatus({ account: ACCOUNT, deploymentId });
      assert.strictEqual((yield* status()).state, "building");
      const buildLogs = yield* Stream.runCollect(
        provider.logs({ account: ACCOUNT, deploymentId: "p0s-build/web:1" }),
      );
      assert.deepStrictEqual(buildLogs, ["step 1"]);

      server.setBuild({
        image: "p0s-build/web:1",
        name: "web",
        state: "failed",
        output: "npm ERR!",
        error: "docker build failed",
      });
      assert.deepStrictEqual(yield* status(), {
        deploymentId: "p0s-build/web:1",
        state: "error",
        message: "docker build failed",
      });

      server.setBuild({ image: "p0s-build/web:1", name: "web", state: "ready", output: "" });
      server.setApp({
        name: "web",
        image: "p0s-build/web:1",
        state: "running",
        health: "none",
        url: "https://web.example.com",
      });
      assert.deepStrictEqual(yield* status(), {
        deploymentId: "p0s-build/web:1",
        state: "ready",
        url: "https://web.example.com",
      });
      const appLogs = yield* Stream.runCollect(
        provider.logs({ account: ACCOUNT, deploymentId: "p0s-build/web:1" }),
      );
      assert.deepStrictEqual(appLogs, ["listening on 3000"]);
      // A newer deploy took over, and an unknown build (server restarted) falls back to the app.
      assert.strictEqual((yield* status("p0s-build/web:0")).state, "canceled");
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("reports a revoked token as expired", () => {
    const server = fakeServer();
    const { storage, stored } = fakeStorage();
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      yield* provider.link({ account: ACCOUNT, token: LINE });
      stored.set(
        `${ACCOUNT.accountId}:connection`,
        JSON.stringify({ url: "https://p0s.example.com", token: "revoked" }),
      );
      const status = yield* provider.status(ACCOUNT);
      assert.strictEqual(status.state, "expired");
      assert.strictEqual((yield* provider.status({ accountId: "other" })).state, "unlinked");
    }).pipe(Effect.provide(server.layer));
  });
});
