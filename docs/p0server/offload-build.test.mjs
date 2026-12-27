import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { offload } from "./offload-build.mjs";

const digest = "sha256:" + "a".repeat(64);
const repo = "registry.example.com:5000/team/my-web";
const pinned = repo + "@" + digest;
const tag = repo + ":release";
const env = {
  P0S_TOKEN: "test-token",
  P0S_URL: "https://admin.example.com:8443/",
  DOCKER_CONFIG: "/docker",
};

function setup(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "offload-test-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const context = NodePath.join(root, "app");
  NodeFS.mkdirSync(context);
  const config = NodePath.join(root, "app.json");
  const app = {
    name: "web",
    port: 3000,
    hostPort: 4100,
    subdomain: "web.eu",
    storage: ["/data"],
    env: { KEY: "runtime-secret" },
    requireSignIn: false,
    source: { _tag: "image", image: "old" },
  };
  NodeFS.writeFileSync(config, JSON.stringify(app));
  const builds = [];
  const requests = [];
  function docker(command, args, options) {
    const metadata = args[args.indexOf("--metadata-file") + 1];
    builds.push({ command, args, options, metadata });
    NodeFS.writeFileSync(
      metadata,
      JSON.stringify({
        "containerimage.digest": digest,
        "containerimage.config.digest": "sha256:" + "b".repeat(64),
      }),
    );
    return { status: 0 };
  }
  async function request(url, init) {
    requests.push({ url: url.href, ...init, body: JSON.parse(init.body) });
    return Response.json({ name: "web", image: pinned });
  }
  return {
    context,
    config,
    app,
    builds,
    requests,
    docker,
    request,
    args: ["--image", tag, "--context", context, "--app", config],
  };
}

NodeTest.test(
  "a named builder pushes once and only the pinned image replaces the app source",
  async (t) => {
    const f = setup(t);
    const file = NodePath.join(f.context, "Dockerfile.app");
    NodeFS.writeFileSync(file, "FROM scratch");
    const args = [
      ...f.args,
      "--builder",
      "build-box",
      "--platform",
      "linux/amd64,linux/arm64",
      "--file",
      file,
    ];
    NodeAssert.equal(await offload(args, env, f.docker, f.request), pinned);
    NodeAssert.equal(f.builds.length, 1);
    const [{ command, args: build, options, metadata }] = f.builds;
    NodeAssert.equal(command, "docker");
    NodeAssert.deepEqual(build.slice(0, 5), ["buildx", "build", "--push", "--tag", tag]);
    NodeAssert.equal(build[build.indexOf("--builder") + 1], "build-box");
    NodeAssert.equal(build[build.indexOf("--platform") + 1], "linux/amd64,linux/arm64");
    NodeAssert.ok(build[build.indexOf("--file") + 1].endsWith("Dockerfile.app"));
    NodeAssert.deepEqual(options, { env: { DOCKER_CONFIG: "/docker" }, stdio: "ignore" });
    NodeAssert.doesNotMatch(JSON.stringify(build), /runtime-secret|test-token/);
    NodeAssert.equal(NodeFS.existsSync(metadata), false);

    NodeAssert.equal(f.requests.length, 1);
    const [post] = f.requests;
    NodeAssert.equal(post.url, "https://admin.example.com:8443/api/deploy/docker/apps");
    NodeAssert.equal(post.method, "POST");
    NodeAssert.equal(post.redirect, "error");
    NodeAssert.equal(post.headers.Authorization, "Bearer test-token");
    NodeAssert.deepEqual(post.body, { ...f.app, source: { _tag: "image", image: pinned } });
  },
);

NodeTest.test(
  "a build without host credentials and a separate deployment share one digest",
  async (t) => {
    const f = setup(t);
    const image = await offload(["--build-only", "--image", tag], {}, f.docker, f.request);
    NodeAssert.equal(image, pinned);
    NodeAssert.equal(f.requests.length, 0);
    NodeAssert.ok(!f.builds[0].args.includes("--builder"));
    NodeFS.writeFileSync(f.config, '{"name":"web"}');
    await offload(["--deploy-only", "--image", image, "--app", f.config], env, f.docker, f.request);
    NodeAssert.equal(f.builds.length, 1);
    NodeAssert.deepEqual(f.requests[0].body, { name: "web", source: { _tag: "image", image } });
  },
);

NodeTest.test(
  "reject unsafe destinations and credentials before publishing or sending secrets",
  async (t) => {
    const f = setup(t);
    for (const P0S_URL of [
      "http://admin.test",
      "https://token@admin.test",
      "https://admin.test/?token",
      "https://admin.test/path/..",
      "https://admin.test:65536",
      "https://admin.test\\@evil.test",
    ]) {
      await NodeAssert.rejects(
        offload(f.args, { ...env, P0S_URL }, f.docker, f.request),
        /Set P0S_URL/,
      );
    }
    for (const image of [
      "user:secret@registry.test/app:tag",
      "org/app:tag",
      "registry.test/../app:tag",
      "registry.test:99999/app:tag",
      "registry.test/app",
    ]) {
      await NodeAssert.rejects(
        offload(["--build-only", "--image", image], {}, f.docker, f.request),
        /Expected a registry/,
      );
    }
    await NodeAssert.rejects(
      offload([...f.args, "--deploy-only"], env, f.docker, f.request),
      /Usage/,
    );
    await NodeAssert.rejects(
      offload(["--deploy-only", "--image", tag, "--app", f.config], env, f.docker, f.request),
      /SHA-256/,
    );
    await NodeAssert.rejects(offload(f.args, {}, f.docker, f.request), /Set P0S_URL/);
    await NodeAssert.rejects(
      offload(f.args, { P0S_URL: env.P0S_URL }, f.docker, f.request),
      /Set P0S_TOKEN/,
    );
    const inside = NodePath.join(f.context, "secrets.json");
    NodeFS.writeFileSync(inside, JSON.stringify(f.app));
    await NodeAssert.rejects(
      offload([...f.args.slice(0, -1), inside], env, f.docker, f.request),
      /outside/,
    );
    NodeAssert.equal(f.builds.length + f.requests.length, 0);
  },
);

NodeTest.test("failed pushes and missing or malformed manifest digests never deploy", async (t) => {
  const f = setup(t);
  for (const result of [null, {}, { "containerimage.digest": digest + "\nmalicious" }]) {
    const docker = (_, args) => {
      if (!result) return { status: 1, stderr: "runtime-secret" };
      NodeFS.writeFileSync(args[args.indexOf("--metadata-file") + 1], JSON.stringify(result));
      return { status: 0 };
    };
    await NodeAssert.rejects(
      offload(f.args, env, docker, f.request),
      /Buildx failed|valid image digest/,
    );
  }
  NodeAssert.equal(f.requests.length, 0);
});

NodeTest.test(
  "deployment failures hide private details and an unrelated HTTP 200 is not success",
  async (t) => {
    const f = setup(t);
    const args = ["--deploy-only", "--image", pinned, "--app", f.config];
    for (const request of [
      async () => {
        throw new Error("test-token");
      },
      async () => new Response("runtime-secret", { status: 403 }),
      async () => Response.json({ name: "web", image: tag, details: "runtime-secret" }),
    ]) {
      await NodeAssert.rejects(offload(args, env, f.docker, request), (error) => {
        NodeAssert.doesNotMatch(error.message, /test-token|runtime-secret/);
        NodeAssert.match(error.message, /confirm|HTTP 403/);
        return true;
      });
    }
  },
);

const preset = {
  builder: "build-box",
  platform: "linux/amd64,linux/arm64",
  repository: repo,
  app: "web",
  port: 3000,
  hostname: "shop.example.com",
  regions: { eu: "https://admin.example.com:8443", us: "https://us.example.com" },
};

NodeTest.test(
  "preview a preset locally, build once and update only the chosen region",
  async (t) => {
    const f = setup(t);
    NodeFS.writeFileSync(f.config, JSON.stringify(preset));
    const args = ["--preset", f.config];
    NodeAssert.deepEqual(JSON.parse(await offload(args, {}, f.docker, f.request)), preset);
    NodeAssert.equal(f.builds.length + f.requests.length, 0);

    const image = await offload(
      [...args, "--build-only", "--tag", "release", "--context", f.context],
      env,
      f.docker,
      f.request,
    );
    NodeAssert.equal(image, pinned);
    const [{ args: build, options }] = f.builds;
    NodeAssert.equal(build[build.indexOf("--tag") + 1], tag);
    NodeAssert.equal(build[build.indexOf("--builder") + 1], preset.builder);
    NodeAssert.equal(build[build.indexOf("--platform") + 1], preset.platform);
    NodeAssert.deepEqual(options.env, { DOCKER_CONFIG: "/docker" });
    NodeAssert.equal(f.requests.length, 0);

    const calls = [];
    const request = async (url, init) => {
      calls.push(url.href);
      NodeAssert.equal(init.redirect, "error");
      NodeAssert.equal(init.headers.Authorization, "Bearer test-token");
      if (init.method === "GET") {
        return Response.json({ app: { name: "web", domains: [preset.hostname] } });
      }
      return f.request(url, init);
    };
    NodeAssert.equal(
      await offload(
        [...args, "--deploy-only", "--region", "eu", "--image", image],
        env,
        f.docker,
        request,
      ),
      image,
    );
    NodeAssert.equal(f.builds.length, 1);
    NodeAssert.deepEqual(calls, [
      env.P0S_URL + "api/deploy/docker/apps/web",
      env.P0S_URL + "api/deploy/docker/apps",
    ]);
    NodeAssert.deepEqual(f.requests[0].body, {
      name: "web",
      port: 3000,
      source: { _tag: "image", image },
    });
  },
);

NodeTest.test(
  "a preset cannot override the trusted origin, repository or saved builder",
  async (t) => {
    const f = setup(t);
    const args = ["--preset", f.config];
    for (const override of [
      { token: "private" },
      { env: { KEY: "private" } },
      { builder: "--push" },
      { hostname: "shop.example.com/secret" },
      { regions: { eu: "https://admin.example.com:8443", us: env.P0S_URL } },
      { regions: { eu: "https://secret@admin.example.com" } },
    ]) {
      NodeFS.writeFileSync(f.config, JSON.stringify({ ...preset, ...override }));
      await NodeAssert.rejects(offload(args, env, f.docker, f.request), /preset|builder|regions/);
    }
    NodeFS.writeFileSync(f.config, JSON.stringify(preset));
    for (const flags of [
      ["--app", f.config, "--image", tag],
      ["--deploy-only", "--image", pinned],
      ["--deploy-only", "--region", "us", "--image", pinned],
      ["--deploy-only", "--region", "eu", "--image", "other.example.com/web@" + digest],
      ["--build-only", "--deploy-only", "--tag", "release"],
      ["--build-only", "--tag", "release", "--builder", "other"],
    ]) {
      await NodeAssert.rejects(
        offload([...args, ...flags], env, f.docker, f.request),
        /Usage|region|repository/,
      );
    }
    NodeAssert.equal(f.builds.length + f.requests.length, 0);
  },
);

NodeTest.test("an unavailable app or mismatched hostname blocks the preset upload", async (t) => {
  const f = setup(t);
  NodeFS.writeFileSync(f.config, JSON.stringify(preset));
  const args = ["--preset", f.config, "--deploy-only", "--region", "eu", "--image", pinned];
  for (const response of [
    new Response("private", { status: 404 }),
    Response.json({ app: { name: "wrong", domains: [preset.hostname] } }),
    Response.json({ app: { name: "web", url: "https://wrong.example.com", domains: [] } }),
  ]) {
    const calls = [];
    await NodeAssert.rejects(
      offload(args, env, f.docker, async (_, init) => {
        calls.push(init.method);
        return response;
      }),
      /existing app|hostname/,
    );
    NodeAssert.deepEqual(calls, ["GET"]);
  }
});
