// @effect-diagnostics nodeBuiltinImport:off -- Builds a project folder in a temp directory to pack.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DeployProviderStorage } from "@t3tools/plugin-api";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { detectProject } from "../detect.ts";
import { contextFiles, isIgnored, packContext, parseIgnoreLine } from "./pack.ts";
import {
  buildFailureMessage,
  buildLogLines,
  makeP0ServerAddStorage,
  makeP0ServerDeployProvider,
  makeP0ServerDomains,
  makeP0ServerUpdates,
  readConnectionLine,
  unreachableMessage,
} from "./provider.ts";

const ACCOUNT = { accountId: "server-1" };
const TOKEN = "p0s_token_abcdefghijklmnop";
const CODE = "ABCD-2345-WXYZ";
const PAIR = `https://p0s.example.com/#pair=${CODE}`;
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

describe("readConnectionLine", () => {
  it("reads the line p0s connect prints and the spaced form", () => {
    assert.deepStrictEqual(readConnectionLine(` ${LINE} `), {
      url: "https://p0s.example.com",
      token: TOKEN,
    });
    assert.deepStrictEqual(readConnectionLine(`https://p0s.example.com ${TOKEN}`), {
      url: "https://p0s.example.com",
      token: TOKEN,
    });
    assert.notProperty(readConnectionLine(`http://127.0.0.1:8080/#token=${TOKEN}`), "problem");
  });

  it("accepts only an unambiguous HTTPS pairing link with the p0server alphabet", () => {
    assert.deepStrictEqual(readConnectionLine(PAIR), {
      url: "https://p0s.example.com",
      code: CODE,
    });
    for (const line of [
      PAIR.replace("https:", "http:"),
      PAIR.replace("2345", "0I1O"),
      PAIR.slice(0, -1),
      PAIR + "&token=" + TOKEN,
      PAIR + "&pair=" + CODE,
      PAIR + " " + TOKEN,
      PAIR.replace("p0s.", "user@p0s."),
    ]) {
      assert.property(readConnectionLine(line), "problem");
    }
  });

  it("says what is wrong with a line it refuses", () => {
    const problem = (text: string) => {
      const read = readConnectionLine(text);
      return "problem" in read ? read.problem : null;
    };
    assert.include(problem(`http://p0s.example.com/#token=${TOKEN}`), "HTTPS only");
    assert.include(problem("https://p0s.example.com"), "missing its token");
    assert.include(problem("not a url"), "starts with https://");
    assert.include(problem("  "), "p0s connect");
  });

  it("tells an untrusted certificate, a bad name and a closed port apart", () => {
    const host = "p0s.example.com";
    assert.include(
      unreachableMessage(host, "DEPTH_ZERO_SELF_SIGNED_CERT"),
      "certificate is not valid",
    );
    assert.include(unreachableMessage(host, "CERT_HAS_EXPIRED"), "p0s config set tls on");
    assert.include(unreachableMessage(host, "ENOTFOUND"), "does not resolve");
    assert.include(unreachableMessage(host, "ECONNREFUSED"), "refused the connection");
    assert.include(unreachableMessage(host, undefined), "Could not reach");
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
      "src/index.js",
    ]);
    assert.deepStrictEqual(tarNames(await packContext(root, ".p0code/Dockerfile")), files);
  });

  it("never uploads secrets, Git or dependencies unless the ignore file asks for them", async () => {
    const files = {
      Dockerfile: "FROM node",
      "index.js": "",
      ".env": "SECRET=1",
      ".env.production": "SECRET=2",
      ".env.example": "SECRET=",
      "apps/web/.env.local": "SECRET=3",
      ".git/config": "",
      "vendor/lib/.git/config": "[remote] url = https://token@example.com",
      "node_modules/x/index.js": "",
      "apps/web/node_modules/y.js": "",
    };
    // No .dockerignore at all, as with a hand-written Dockerfile.
    assert.deepStrictEqual(await contextFiles(await tempProject(files), "Dockerfile"), [
      ".env.example",
      "Dockerfile",
      "index.js",
    ]);
    // A `!` line is how a project says it means to ship one.
    const intended = await tempProject({ ...files, ".dockerignore": "!.env.production\n" });
    assert.include(await contextFiles(intended, "Dockerfile"), ".env.production");
    assert.notInclude(await contextFiles(intended, "Dockerfile"), ".env");
  });

  it.effect(
    "keeps example env files, also in folders the project ignores, without walking node_modules",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          tempProject({
            "package.json": JSON.stringify({ scripts: { start: "node server.js" } }),
            "server.js": "",
            ".env": "SECRET=1",
            ".env.example": "SECRET=",
            "fixtures/.env.example": "",
            "fixtures/data.json": "",
            "node_modules/x/.env.example": "",
            ".next/cache/.env.example": "",
            ".dockerignore": "fixtures\n!**/.env.example\n",
          }),
        );
        const detection = yield* detectProject(root);
        const locked = ["node_modules/x", ".next/cache"].map((path) => NodePath.join(root, path));
        const files = yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(root, ".p0code"));
          await NodeFSP.writeFile(
            NodePath.join(root, ".p0code/Dockerfile.dockerignore"),
            detection?.generatedDockerignore ?? "",
          );
          await NodeFSP.writeFile(
            NodePath.join(root, ".p0code/Dockerfile"),
            detection?.generated ?? "",
          );
          // Unreadable ignored folders: never entered, or passed over without failing the upload.
          for (const folder of locked) await NodeFSP.chmod(folder, 0o000);
          try {
            return await contextFiles(root, ".p0code/Dockerfile");
          } finally {
            for (const folder of locked) await NodeFSP.chmod(folder, 0o755);
          }
        });
        assert.deepStrictEqual(files, [
          ".dockerignore",
          ".env.example",
          ".p0code/Dockerfile",
          "fixtures/.env.example",
          "package.json",
          "server.js",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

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
  let uploadFailure: { status: number; body: unknown } | null = null;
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
      if (
        url.pathname === "/api/deploy/docker/builds" ||
        url.pathname === "/api/deploy/docker/builds/with-storage"
      ) {
        if (request.method === "POST" && uploadFailure !== null) {
          return reply(uploadFailure.status, uploadFailure.body);
        }
        return request.method === "POST"
          ? reply(202, { ...build, state: "queued" })
          : reply(200, build);
      }
      // Newer servers add the app's history; older clients must not mind.
      if (url.pathname === "/api/deploy/docker/apps/web") {
        return reply(200, { app, history: [{ action: "deploy", image: app.image, at: "" }] });
      }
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
    setApp: (
      next: typeof app & {
        oomKilled?: boolean;
        subdomain?: string;
        domains?: string[];
        storage?: string[];
      },
    ) => void (app = next),
    failUpload: (status: number, body: unknown) => void (uploadFailure = { status, body }),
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

describe("build reports", () => {
  const build = { image: "p0s-build/web:1", name: "web", state: "failed" as const };

  it("sums up a failed build in a line, from older and newer servers alike", () => {
    // Older servers put the end of the build output in `error`.
    const dump = [
      "docker build failed:",
      "#5 [2/2] RUN npm run build",
      "#5 0.300 error TS2304: Cannot find name 'foo'.",
      'ERROR: failed to build: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
    ].join("\n");
    assert.strictEqual(
      buildFailureMessage({ ...build, error: dump }),
      "Docker build failed: `npm run build` exited with code 2. Open Logs for the build output.",
    );
    // Newer servers keep the output apart and point at it "below".
    assert.strictEqual(
      buildFailureMessage({
        ...build,
        error:
          "The project could not be built. Check the build output below, fix the error and deploy again.",
        output: [
          "#5 [2/2] RUN npm run build",
          '#5 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 2',
          "------",
        ].join("\n"),
      }),
      "The project could not be built: `npm run build` exited with code 2. Open Logs for the build output.",
    );
    assert.strictEqual(
      buildFailureMessage({
        ...build,
        output:
          'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
      }),
      "The build failed: `npm ci` exited with code 1. Open Logs for the build output.",
    );
    assert.strictEqual(
      buildFailureMessage({
        ...build,
        error: "The build exceeded the 30-minute limit. Check the build output and try again.",
      }),
      "The build exceeded the 30-minute limit. Open Logs for the build output.",
    );
    assert.strictEqual(
      buildFailureMessage({ ...build, error: "deploy failed: port 3000 is not listening" }),
      "Deploy failed: port 3000 is not listening. Open Logs for the build output.",
    );
    assert.strictEqual(
      buildFailureMessage(build),
      "The build failed. Open Logs for the build output.",
    );
    // The dump repeats the output's end, so the logs keep only its first line.
    const output = dump.split("\n").slice(1).join("\n");
    assert.deepStrictEqual(buildLogLines({ ...build, output, error: dump }), [
      ...output.split("\n"),
      "",
      "docker build failed:",
    ]);
    // A server without `output` still shows the reason.
    assert.deepStrictEqual(buildLogLines({ ...build, error: "upload failed" }), ["upload failed"]);
  });
});

describe("p0server provider", () => {
  it.effect("exchanges a pairing link once and checks Docker with only the issued token", () => {
    const { storage, stored } = fakeStorage();
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ token: TOKEN }))
      .mockResolvedValueOnce(
        Response.json({
          engine: { available: false, version: null, message: "Docker is offline." },
          apps: [],
        }),
      );
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      const linked = yield* provider.link({ account: ACCOUNT, token: PAIR });
      assert.deepStrictEqual(linked, {
        _tag: "linked",
        accountLabel: "p0s.example.com",
        warnings: [{ code: "docker-unavailable", message: "Docker is offline." }],
      });
      assert.strictEqual(upstream.mock.calls.length, 2);
      const [url, init] = upstream.mock.calls[0]!;
      const [apps, check] = upstream.mock.calls[1]!;
      assert.strictEqual(String(url), "https://p0s.example.com/api/auth/pair");
      assert.strictEqual(init?.method, "POST");
      assert.strictEqual(init?.redirect, "error");
      assert.isFalse(new Headers(init?.headers).has("origin"));
      assert.isFalse(new Headers(init?.headers).has("authorization"));
      assert.strictEqual(
        yield* Effect.promise(() => new Request(url, init).text()),
        JSON.stringify({ code: CODE }),
      );
      assert.strictEqual(String(apps), "https://p0s.example.com/api/deploy/docker/apps");
      assert.strictEqual(new Headers(check?.headers).get("authorization"), `Bearer ${TOKEN}`);
      assert.deepStrictEqual(
        [...stored.values()],
        [JSON.stringify({ url: "https://p0s.example.com", token: TOKEN })],
      );
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  });

  it.effect("never retries, reflects secrets or replaces credentials on pairing failure", () =>
    Effect.gen(function* () {
      const { storage, stored } = fakeStorage();
      stored.set(`${ACCOUNT.accountId}:connection`, "previous");
      const provider = yield* makeP0ServerDeployProvider(storage);
      for (const status of [401, 429, 307, 200, 500]) {
        const upstream = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(Response.json({ token: CODE, message: CODE + TOKEN }, { status }));
        const error = yield* provider
          .link({ account: ACCOUNT, token: PAIR })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
        if (status === 401) assert.include(error.message, "expired");
        assert.notInclude(error.message, CODE);
        assert.notInclude(error.message, TOKEN);
        assert.strictEqual(upstream.mock.calls.length, 1);
        assert.deepStrictEqual([...stored.values()], ["previous"]);
      }
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
  );

  it.effect("does not store or expose a token when the subsequent app check fails", () => {
    const { storage, stored } = fakeStorage();
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ token: TOKEN }))
      .mockResolvedValueOnce(Response.json({ message: CODE + TOKEN }, { status: 500 }));
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      const error = yield* provider.link({ account: ACCOUNT, token: PAIR }).pipe(Effect.flip);
      assert.strictEqual(upstream.mock.calls.length, 2);
      assert.notInclude(error.message, CODE);
      assert.notInclude(error.message, TOKEN);
      assert.strictEqual(stored.size, 0);
    }).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
  });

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
      assert.strictEqual(upload?.url.pathname, "/api/deploy/docker/builds");
      assert.isUndefined(upload?.headers["x-deploy-storage"]);
      assert.strictEqual(upload?.url.searchParams.get("name"), "web");
      assert.strictEqual(upload?.url.searchParams.get("dockerfile"), "Dockerfile");
      assert.deepStrictEqual(
        JSON.parse(Buffer.from(upload?.headers["x-deploy-env"] ?? "", "base64").toString()),
        { API_KEY: "value" },
      );

      const status = (deploymentId = "p0s-build/web:1") =>
        provider.deploymentStatus({ account: ACCOUNT, deploymentId });
      assert.deepStrictEqual(yield* status(), {
        deploymentId: "p0s-build/web:1",
        state: "building",
        message: "Building: step 1",
      });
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
        message: "Docker build failed. Open Logs for the build output.",
      });
      // The deploy before it keeps answering, and the message says so.
      server.setApp({
        name: "web",
        image: "p0s-build/web:0",
        state: "running",
        health: "none",
        url: "https://web.example.com",
      });
      assert.strictEqual(
        (yield* status()).message,
        "Docker build failed. Open Logs for the build output. The previous deploy is still live.",
      );
      assert.deepStrictEqual(
        yield* Stream.runCollect(
          provider.logs({ account: ACCOUNT, deploymentId: "p0s-build/web:1" }),
        ),
        ["npm ERR!", "", "docker build failed"],
      );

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
      server.setBuild({
        image: "p0s-build/web:1",
        name: "web",
        state: "ready",
        output: "",
        httpsUnverified: true,
      });
      assert.match((yield* status()).message ?? "", /HTTPS was not verified/);
      const appLogs = yield* Stream.runCollect(
        provider.logs({ account: ACCOUNT, deploymentId: "p0s-build/web:1" }),
      );
      assert.deepStrictEqual(appLogs, ["listening on 3000"]);
      server.setApp({
        name: "web",
        image: "p0s-build/web:1",
        state: "exited",
        health: "none",
        oomKilled: true,
        url: "https://web.example.com",
      });
      const killed = yield* status();
      assert.strictEqual(killed.state, "error");
      assert.match(killed.message ?? "", /out-of-memory/);
      // A crash loop is a failure; a deliberate stop is not.
      server.setApp({
        name: "web",
        image: "p0s-build/web:1",
        state: "restarting",
        health: "none",
        url: "https://web.example.com",
      });
      assert.strictEqual((yield* status()).state, "error");
      server.setApp({
        name: "web",
        image: "p0s-build/web:1",
        state: "exited",
        health: "none",
        url: "https://web.example.com",
      });
      assert.include(yield* status(), {
        state: "canceled",
        message: "The app is stopped. Start it from your server's panel.",
      });
      // A newer deploy took over, and an unknown build (server restarted) falls back to the app.
      assert.strictEqual((yield* status("p0s-build/web:0")).state, "canceled");
    }).pipe(Effect.provide(server.layer));
  });

  it.effect(
    "requires a storage-aware build and reports only the deployed app's actual folders",
    () => {
      const server = fakeServer();
      return Effect.gen(function* () {
        const provider = yield* makeP0ServerDeployProvider(fakeStorage().storage);
        yield* provider.link({ account: ACCOUNT, token: LINE });
        const root = yield* Effect.promise(() => tempProject({ Dockerfile: "FROM nginx" }));
        const deploy = provider.deploy({
          account: ACCOUNT,
          target: { kind: "docker-app", id: "web" },
          source: { kind: "local-build", projectRoot: root },
          environment: "production",
          storage: ["/data", "/uploads"],
        });
        const { deploymentId } = yield* deploy;
        const upload = server.requests.at(-1);
        assert.strictEqual(upload?.url.pathname, "/api/deploy/docker/builds/with-storage");
        assert.deepStrictEqual(
          JSON.parse(Buffer.from(upload?.headers["x-deploy-storage"] ?? "", "base64").toString()),
          ["/data", "/uploads"],
        );
        const status = provider.deploymentStatus({ account: ACCOUNT, deploymentId });
        assert.notProperty(yield* status, "storage");
        server.setBuild({ image: deploymentId, name: "web", state: "ready" });
        const app = { name: "web", image: deploymentId, state: "running", health: "none", url: "" };
        server.setApp({ ...app, storage: ["/data"] });
        assert.deepStrictEqual((yield* status).storage, ["/data"]);
        server.setApp({ ...app, storage: [] });
        assert.deepStrictEqual((yield* status).storage, []);
        server.setApp({ ...app, image: "p0s-build/web:2", storage: ["/other"] });
        assert.notProperty(yield* status, "storage");

        for (const code of [404, 405]) {
          server.failUpload(code, "");
          const before = server.requests.length;
          assert.include((yield* deploy.pipe(Effect.flip)).message, "Update p0server");
          assert.strictEqual(server.requests.length, before + 1);
        }
        server.failUpload(409, { message: "storage already configured" });
        assert.strictEqual(
          (yield* deploy.pipe(Effect.flip)).message,
          "Storage already configured.",
        );
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect("reads attached hosts without inferring DNS or TLS verification", () => {
    const server = fakeServer();
    const { storage } = fakeStorage();
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      yield* provider.link({ account: ACCOUNT, token: LINE });
      const list = (id = "web") =>
        provider.listDomains({ account: ACCOUNT, target: { kind: "docker-app", id } });
      const settingsUrl = "https://p0s.example.com/#/apps/web/settings";
      const app = {
        name: "web",
        image: "p0s-build/web:1",
        state: "running",
        health: "none",
        url: "https://api.shop.apps.example.com",
      };
      server.setApp({ ...app, subdomain: "api.shop", domains: ["shop.example.org"] });
      assert.deepStrictEqual(yield* list(), [
        {
          kind: "generated",
          name: "api.shop.apps.example.com",
          url: app.url,
          settingsUrl,
          cnameTarget: "cname.apps.example.com",
        },
        { kind: "custom", name: "shop.example.org", url: "https://shop.example.org", settingsUrl },
      ]);
      assert.strictEqual(
        server.requests.at(-1)?.url.pathname,
        "/api/deploy/docker/apps/web/domains",
      );
      server.setApp(app);
      assert.notProperty((yield* list())[0], "cnameTarget");
      server.setApp({ ...app, subdomain: "wrong" });
      assert.notProperty((yield* list())[0], "cnameTarget");
      server.setApp({ ...app, url: "http://web.apps.example.com", subdomain: "web" });
      assert.notProperty((yield* list())[0], "cnameTarget");
      server.setApp({ ...app, url: "https://secret@example.org" });
      yield* list().pipe(Effect.flip, Effect.asVoid);
      yield* list("missing").pipe(Effect.flip, Effect.asVoid);
      assert.isTrue(server.requests.every((request) => request.method === "GET"));
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("passes on why the server refused an upload", () => {
    const server = fakeServer();
    const { storage } = fakeStorage();
    return Effect.gen(function* () {
      const provider = yield* makeP0ServerDeployProvider(storage);
      yield* provider.link({ account: ACCOUNT, token: LINE });
      const root = yield* Effect.promise(() => tempProject({ Dockerfile: "FROM nginx" }));
      const deploy = provider
        .deploy({
          account: ACCOUNT,
          target: { kind: "docker-app", id: "web" },
          source: { kind: "local-build", projectRoot: root },
          environment: "production",
        })
        .pipe(Effect.flip);
      server.failUpload(507, {
        message: "start upload: the server is out of disk space; free space and deploy again",
      });
      assert.strictEqual(
        (yield* deploy).message,
        "Start upload: the server is out of disk space; free space and deploy again.",
      );
      server.failUpload(507, "");
      assert.include((yield* deploy).message, "out of disk space");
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
      assert.strictEqual(status.identity, "https://p0s.example.com");
      assert.strictEqual((yield* provider.status({ accountId: "other" })).state, "unlinked");
    }).pipe(Effect.provide(server.layer));
  });
});

describe("p0server app settings", () => {
  const TARGET = { kind: "docker-app" as const, id: "web" };
  const answering = (reply: (request: { path: string; body: string }) => Response) =>
    vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const request = new Request(url, init);
      return reply({ path: new URL(request.url).pathname, body: await request.text() });
    });
  const linked = () => {
    const fake = fakeStorage();
    fake.stored.set(
      `${ACCOUNT.accountId}:connection`,
      JSON.stringify({ url: "https://p0s.example.com", token: TOKEN }),
    );
    return fake.storage;
  };
  const layer = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

  const app = {
    name: "web",
    subdomain: "web",
    image: "web:1",
    state: "running",
    health: "none",
    url: "https://web.apps.example.com",
    domains: ["shop.my.test"],
  };
  const settingsUrl = "https://p0s.example.com/#/apps/web/settings";
  it.effect(
    "combines checks with validated app details and preserves attachments on older servers",
    () =>
      Effect.gen(function* () {
        const provider = yield* makeP0ServerDeployProvider(linked());
        const list = (upstream: typeof fetch) =>
          provider
            .listDomains({ account: ACCOUNT, target: TARGET })
            .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
        const checked = answering(({ path }) =>
          path === "/api/deploy/docker/apps/web/domains"
            ? Response.json({
                target: "cname.apps.example.com",
                domains: [{ domain: "shop.my.test", ready: false, message: "Add a CNAME." }],
              })
            : Response.json({ app }),
        );
        const generated = {
          kind: "generated" as const,
          name: "web.apps.example.com",
          url: app.url,
          settingsUrl,
          cnameTarget: "cname.apps.example.com",
        };
        const custom = {
          kind: "custom" as const,
          name: "shop.my.test",
          url: "https://shop.my.test",
          settingsUrl,
        };
        assert.deepStrictEqual(yield* list(checked), [
          generated,
          { ...custom, verified: false, message: "Add a CNAME." },
        ]);
        const older = answering(({ path }) =>
          path.endsWith("/domains")
            ? new Response("404 page not found", { status: 404 })
            : Response.json({ app }),
        );
        assert.deepStrictEqual(yield* list(older), [generated, custom]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "requires confirmation of the named app and folder and never falls back to a deploy",
    () =>
      Effect.gen(function* () {
        const add = yield* makeP0ServerAddStorage(linked());
        const send = (response: Response) => {
          const upstream = answering(({ path, body }) => {
            assert.strictEqual(path, "/api/deploy/docker/apps/web/storage");
            assert.deepStrictEqual(JSON.parse(body), { path: "/data" });
            return response;
          });
          return add(ACCOUNT, "web", "/data").pipe(
            Effect.provideService(FetchHttpClient.Fetch, upstream),
            Effect.ensuring(Effect.sync(() => assert.strictEqual(upstream.mock.calls.length, 1))),
          );
        };
        const storage = ["/uploads", "/data"];
        assert.deepStrictEqual(yield* send(Response.json({ ...app, storage })), storage);
        for (const wrong of [
          app,
          { ...app, storage: ["/uploads"] },
          { ...app, name: "other", storage },
        ]) {
          assert.match((yield* Effect.flip(send(Response.json(wrong)))).message, /did not confirm/);
        }
        const older = yield* Effect.flip(send(new Response("404 page not found", { status: 404 })));
        assert.match(older.message, /update p0server/);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("sends a domain change and explains an older server's refusal", () =>
    Effect.gen(function* () {
      const change = yield* makeP0ServerDomains(linked());
      const add = (upstream: typeof fetch) =>
        change(ACCOUNT, "web", { action: "add", domain: "shop.my.test" }).pipe(
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
      const sent: Array<unknown> = [];
      yield* add(
        answering((request) => {
          sent.push(request);
          return Response.json({
            name: "web",
            image: "i",
            state: "running",
            health: "none",
            url: "",
          });
        }),
      );
      assert.deepStrictEqual(sent, [
        {
          path: "/api/deploy/docker/apps/web/actions",
          body: JSON.stringify({ action: "add-domain", domain: "shop.my.test" }),
        },
      ]);
      const remaining = yield* change(ACCOUNT, "web", {
        action: "remove",
        domain: "other.my.test",
      }).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          answering(({ path }) =>
            path.endsWith("/actions")
              ? Response.json(app)
              : Response.json({ message: "check unavailable" }, { status: 503 }),
          ),
        ),
      );
      assert.strictEqual(remaining[1]?.name, "shop.my.test");
      assert.isUndefined(remaining[1]?.verified);
      assert.include(remaining[1]?.message ?? "", "Check unavailable");
      const refused = yield* add(
        answering(() =>
          Response.json(
            { message: "manage custom domains in the signed-in portal" },
            { status: 400 },
          ),
        ),
      ).pipe(Effect.flip);
      assert.include(refused.message, "Update p0server");
    }).pipe(Effect.provide(layer)),
  );
});

/** A p0server that updates itself: it drops off for a few polls while it restarts. */
const fakeUpdatingServer = () => {
  const state: {
    version: string;
    canUpdate: boolean;
    routes: boolean;
    stallBody: boolean;
    losePostResponse: boolean;
    postStatus: number | undefined;
    pollStatuses: number[];
    stallPostBody: boolean;
    update: Record<string, string> | undefined;
    /** Polls the restart takes; Infinity never comes back. */
    restartPolls: number;
    failWith: string | null;
    /** The new binary is already running when the attempt is recorded as failed. */
    failsAfterInstall: boolean;
  } = {
    version: "0.2.7-nightly.20261213.43",
    canUpdate: true,
    routes: true,
    stallBody: false,
    losePostResponse: false,
    postStatus: undefined,
    pollStatuses: [],
    stallPostBody: false,
    update: undefined,
    restartPolls: 2,
    failWith: null,
    failsAfterInstall: false,
  };
  let down = 0;
  const posted: Array<unknown> = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(
            state.stallPostBody && request.method === "POST"
              ? new ReadableStream()
              : typeof body === "string"
                ? body
                : JSON.stringify(body),
            {
              status,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        return reply(401, { error: "authentication required" });
      }
      if (!state.routes) return reply(404, "404 page not found");
      if (url.pathname === "/api/deploy/server" && request.method === "GET") {
        const pollStatus = state.pollStatuses.shift();
        if (pollStatus !== undefined)
          return reply(pollStatus, { error: "temporarily unavailable" });
        if (state.stallBody) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(new ReadableStream(), {
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (down > 0) {
          down -= 1;
          // Caddy answers 502 while p0server is down; then the box drops connections entirely.
          if (down % 2 === 0) return reply(502, "");
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "ECONNRESET" }),
          });
        }
        if (state.update?.state === "pending" && Number.isFinite(state.restartPolls)) {
          const target = state.update.target!;
          if (state.failWith === null) {
            state.version = target;
            state.update = { state: "done", target, at: "2026-12-13T12:00:00Z" };
          } else {
            if (state.failsAfterInstall) state.version = target;
            state.update = {
              state: "failed",
              target,
              error: state.failWith,
              output: "download: 404 Not Found",
            };
          }
        }
        return reply(200, {
          version: state.version,
          canUpdate: state.canUpdate,
          ...(state.canUpdate && state.update !== undefined ? { update: state.update } : {}),
        });
      }
      if (url.pathname === "/api/deploy/server/update" && request.method === "POST") {
        const body =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as { version: string })
            : { version: "" };
        posted.push(body);
        if (state.postStatus !== undefined)
          return reply(state.postStatus, { error: `request rejected (${state.postStatus})` });
        if (!state.canUpdate) {
          return reply(501, { error: "this server was installed before it could update itself" });
        }
        if (state.update?.state === "pending" || state.update?.state === "running") {
          if (state.losePostResponse) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "ECONNRESET" }),
            });
          }
          return reply(409, {
            error: "an update to " + state.update.target + " is already running",
          });
        }
        if (body.version === state.version)
          return reply(200, { state: "done", target: body.version });
        state.update = { state: "pending", target: body.version };
        down = Number.isFinite(state.restartPolls) ? state.restartPolls : Number.MAX_SAFE_INTEGER;
        if (state.losePostResponse) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "ECONNRESET" }),
          });
        }
        return reply(202, { state: "pending", target: body.version });
      }
      return reply(404, { error: "not found" });
    }),
  );
  return {
    layer: Layer.mergeAll(NodeServices.layer, Layer.succeed(HttpClient.HttpClient, client)),
    state,
    posted,
  };
};

describe("p0server self-update", () => {
  const TARGET = "0.2.7-nightly.20261214.44";

  /** Runs an update while the test clock moves through `polls` poll intervals. */
  const driven = <A, E>(effect: Effect.Effect<A, E>, polls: number) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect);
      for (let poll = 0; poll < polls; poll += 1) yield* TestClock.adjust("3 seconds");
      return yield* Fiber.join(fiber);
    });

  const linked = Effect.gen(function* () {
    const { storage, stored } = fakeStorage();
    stored.set(
      `${ACCOUNT.accountId}:connection`,
      JSON.stringify({ url: "https://p0s.example.com", token: TOKEN }),
    );
    return yield* makeP0ServerUpdates(storage);
  });

  it.effect("rides out a lost POST response and restart, then reports the new version", () => {
    const server = fakeUpdatingServer();
    server.state.restartPolls = 4;
    server.state.losePostResponse = true;
    return Effect.gen(function* () {
      const updates = yield* linked;
      assert.deepStrictEqual(yield* updates.status(ACCOUNT), {
        host: "p0s.example.com",
        version: "0.2.7-nightly.20261213.43",
        canUpdate: true,
      });
      server.state.pollStatuses = [408, 425, 429];
      const result = yield* driven(updates.update(ACCOUNT, `v${TARGET}`), 10);
      assert.deepStrictEqual(result, { status: "updated", version: TARGET });
      // The server gets the bare version; it maps it to the release tag itself.
      assert.deepStrictEqual(server.posted, [{ version: TARGET }]);
      assert.include(yield* updates.status(ACCOUNT), { version: TARGET });
      // Asking again for the version it runs restarts nothing.
      assert.deepStrictEqual(yield* updates.update(ACCOUNT, TARGET), {
        status: "current",
        version: TARGET,
      });
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("fails explicit POST rejections without waiting for a restart or posting again", () =>
    Effect.gen(function* () {
      for (const status of [429, 500]) {
        const server = fakeUpdatingServer();
        server.state.postStatus = status;
        yield* Effect.gen(function* () {
          const updates = yield* linked;
          const error = yield* updates.update(ACCOUNT, TARGET).pipe(Effect.flip);
          assert.strictEqual(error.message, `Request rejected (${status}).`);
          assert.deepStrictEqual(server.posted, [{ version: TARGET }]);
          assert.isUndefined(server.state.update);
        }).pipe(Effect.provide(server.layer));
      }
    }),
  );

  it.effect("bounds stalled POST success and error response bodies", () =>
    Effect.gen(function* () {
      for (const status of [200, 500]) {
        const server = fakeUpdatingServer();
        server.state.stallPostBody = true;
        if (status === 200) server.state.version = TARGET;
        else server.state.postStatus = status;
        yield* Effect.gen(function* () {
          const updates = yield* linked;
          const result = yield* driven(Effect.result(updates.update(ACCOUNT, TARGET)), 12);
          if (status === 200) {
            assert.deepStrictEqual(result, Result.succeed({ status: "updated", version: TARGET }));
          } else {
            assert.isTrue(Result.isFailure(result));
            if (Result.isFailure(result))
              assert.strictEqual(result.failure.message, "The server answered 500.");
          }
          assert.deepStrictEqual(server.posted, [{ version: TARGET }]);
        }).pipe(Effect.provide(server.layer));
      }
    }),
  );

  it.effect("passes on why the update failed after the server rolled back", () => {
    const server = fakeUpdatingServer();
    server.state.failWith = "release v0.2.7-nightly.20261214.44 has no p0s-linux-arm64.tar.gz";
    return Effect.gen(function* () {
      const updates = yield* linked;
      const error = yield* driven(updates.update(ACCOUNT, TARGET), 4).pipe(Effect.flip);
      assert.strictEqual(
        error.message,
        "Release v0.2.7-nightly.20261214.44 has no p0s-linux-arm64.tar.gz.\ndownload: 404 Not Found",
      );
      assert.isUndefined((yield* updates.status(ACCOUNT)).update?.output);
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("counts the update as done when the target runs despite a failed attempt", () => {
    const server = fakeUpdatingServer();
    server.state.failWith = "updater interrupted";
    server.state.failsAfterInstall = true;
    return Effect.gen(function* () {
      const updates = yield* linked;
      const result = yield* driven(updates.update(ACCOUNT, TARGET), 4);
      assert.deepStrictEqual(result, { status: "updated", version: TARGET });
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("fails at once when an unanswered POST never queued, despite a stale done", () =>
    Effect.gen(function* () {
      const stale = { state: "done", target: TARGET, at: "2026-12-01T12:00:00Z" };
      for (const update of [undefined, stale]) {
        const server = fakeUpdatingServer();
        server.state.postStatus = 502;
        server.state.update = update;
        yield* Effect.gen(function* () {
          const updates = yield* linked;
          const error = yield* driven(updates.update(ACCOUNT, TARGET).pipe(Effect.flip), 1);
          assert.strictEqual(
            error.message,
            "The update request did not reach p0s.example.com. Try again.",
          );
          assert.deepStrictEqual(server.posted, [{ version: TARGET }]);
        }).pipe(Effect.provide(server.layer));
      }
    }),
  );

  it.effect("gives up when the server does not come back in three minutes", () => {
    const server = fakeUpdatingServer();
    server.state.restartPolls = Number.POSITIVE_INFINITY;
    return Effect.gen(function* () {
      const updates = yield* linked;
      const error = yield* driven(updates.update(ACCOUNT, TARGET), 61).pipe(Effect.flip);
      assert.include(
        error.message,
        "did not come back on 0.2.7-nightly.20261214.44 within 3 minutes",
      );
      assert.include((yield* updates.status(ACCOUNT)).problem ?? "", "p0s.example.com");
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("keeps the update deadline when a poll returns headers but stalls its body", () => {
    const server = fakeUpdatingServer();
    server.state.stallBody = true;
    return Effect.gen(function* () {
      const updates = yield* linked;
      const [elapsed, error] = yield* driven(
        updates.update(ACCOUNT, TARGET).pipe(Effect.flip, Effect.timed),
        65,
      );
      assert.strictEqual(Duration.toMillis(elapsed), 180_000);
      assert.include(error.message, "within 3 minutes");
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("says to re-run the installer on a box that cannot update itself", () => {
    const server = fakeUpdatingServer();
    server.state.canUpdate = false;
    return Effect.gen(function* () {
      const updates = yield* linked;
      assert.deepStrictEqual(yield* updates.status(ACCOUNT), {
        host: "p0s.example.com",
        version: "0.2.7-nightly.20261213.43",
        canUpdate: false,
      });
      const error = yield* updates.update(ACCOUNT, TARGET).pipe(Effect.flip);
      assert.include(error.message, "Re-run the installer once");
      // A p0server from before self-update has no such routes at all.
      server.state.routes = false;
      assert.deepStrictEqual(yield* updates.status(ACCOUNT), {
        host: "p0s.example.com",
        version: null,
        canUpdate: false,
      });
      assert.include(
        (yield* updates.update(ACCOUNT, TARGET).pipe(Effect.flip)).message,
        "Re-run the installer once",
      );
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("follows the same update another client started, and refuses another", () => {
    const server = fakeUpdatingServer();
    return Effect.gen(function* () {
      const updates = yield* linked;
      server.state.update = { state: "running", target: "0.2.8" };
      const refused = yield* updates.update(ACCOUNT, TARGET).pipe(Effect.flip);
      assert.strictEqual(refused.message, "An update to 0.2.8 is already running.");

      server.state.update = { state: "pending", target: TARGET };
      server.state.pollStatuses = [502];
      const joined = yield* driven(updates.update(ACCOUNT, TARGET), 2);
      assert.deepStrictEqual(joined, { status: "updated", version: TARGET });
    }).pipe(Effect.provide(server.layer));
  });

  it.effect(
    "counts a 409 as current when the other update finished before the follow-up read",
    () => {
      const server = fakeUpdatingServer();
      server.state.postStatus = 409;
      server.state.version = TARGET;
      server.state.update = { state: "done", target: TARGET, at: "2026-12-14T12:00:00Z" };
      return Effect.gen(function* () {
        const updates = yield* linked;
        assert.deepStrictEqual(yield* updates.update(ACCOUNT, TARGET), {
          status: "current",
          version: TARGET,
        });
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect("reports a different running target after losing a POST conflict response", () => {
    const server = fakeUpdatingServer();
    server.state.losePostResponse = true;
    server.state.update = { state: "running", target: "0.2.8" };
    return Effect.gen(function* () {
      const updates = yield* linked;
      const error = yield* driven(updates.update(ACCOUNT, TARGET).pipe(Effect.flip), 1);
      assert.strictEqual(error.message, "An update to 0.2.8 is already running.");
      assert.deepStrictEqual(server.posted, [{ version: TARGET }]);
    }).pipe(Effect.provide(server.layer));
  });
});
