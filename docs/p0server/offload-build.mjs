#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const usage = `Usage: node offload-build.mjs --image REGISTRY/REPO:TAG (--app FILE | --build-only)
       node offload-build.mjs --deploy-only --image REGISTRY/REPO@sha256:DIGEST --app FILE
Build options: --builder NAME --platform linux/amd64[,linux/arm64] --context DIR --file Dockerfile
Set P0S_URL and P0S_TOKEN for deployment. Success prints the pinned image reference.`;

class Failure extends Error {}

function options(args) {
  const string = { type: "string" };
  const flag = { type: "boolean" };
  try {
    return NodeUtil.parseArgs({
      args,
      options: {
        image: string,
        app: string,
        builder: string,
        platform: string,
        context: string,
        file: string,
        "build-only": flag,
        "deploy-only": flag,
        help: flag,
      },
    }).values;
  } catch {
    throw new Failure(usage);
  }
}

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

function validHost(host) {
  const [name, port, extra] = host.split(":");
  return (
    extra === undefined &&
    name.length <= 253 &&
    name.split(".").every((part) => label.test(part)) &&
    (port === undefined || /^[1-9]\d{0,4}$/.test(port)) &&
    URL.parse("https://" + host)?.hostname === name
  );
}

function repository(image, pinned) {
  const match = pinned
    ? /^(.+)@(sha256:[0-9a-f]{64})$/.exec(image)
    : /^(.+):[\w][\w.-]{0,127}$/.exec(image);
  const repo = match?.[1] ?? "";
  const [registry, ...parts] = repo.split("/");
  if (
    !validHost(registry) ||
    !(registry.includes(".") || registry.includes(":") || registry === "localhost") ||
    !parts.length ||
    !parts.every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part)) ||
    repo.length + "@sha256:".length + 64 > 255
  ) {
    throw new Failure(
      pinned
        ? "Expected a fully qualified image pinned by SHA-256."
        : "Expected a registry, repository and tag, e.g. ghcr.io/org/web:v1.",
    );
  }
  return repo;
}

function deployment(file, env) {
  const host = /^https:\/\/([^/]+)\/?$/i.exec(env.P0S_URL)?.[1]?.toLowerCase();
  if (!host || !validHost(host)) {
    throw new Failure(
      "Set P0S_URL to an HTTPS admin origin without credentials, paths or query strings.",
    );
  }
  if (!env.P0S_TOKEN || !/^[\x21-\x7e]+$/.test(env.P0S_TOKEN)) {
    throw new Failure("Set P0S_TOKEN to a p0server API token.");
  }
  let app;
  try {
    app = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch {
    throw new Failure("Cannot read --app as JSON.");
  }
  const fields = [
    "name",
    "source",
    "port",
    "hostPort",
    "subdomain",
    "storage",
    "env",
    "requireSignIn",
  ];
  if (
    typeof app?.name !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,47}$/.test(app.name) ||
    Object.keys(app).some((key) => !fields.includes(key)) ||
    [app.port, app.hostPort].some(
      (p) => p != null && (!Number.isInteger(p) || p < 1 || p > 65535),
    ) ||
    (app.requireSignIn != null && typeof app.requireSignIn !== "boolean") ||
    (app.storage != null &&
      (!Array.isArray(app.storage) || app.storage.some((path) => typeof path !== "string"))) ||
    (app.env != null &&
      (typeof app.env !== "object" ||
        Array.isArray(app.env) ||
        Object.values(app.env).some((value) => typeof value !== "string"))) ||
    (app.subdomain != null &&
      (typeof app.subdomain !== "string" ||
        app.subdomain.split(".").length > 2 ||
        !app.subdomain.split(".").every((part) => label.test(part))))
  ) {
    throw new Failure("Check the app name and deploy settings in --app.");
  }
  return { url: new URL("/api/deploy/docker/apps", env.P0S_URL), app, token: env.P0S_TOKEN };
}

function build(o, repo, env, docker, app) {
  if (
    (o.builder !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(o.builder)) ||
    (o.platform !== undefined &&
      !o.platform.split(",").every((p) => /^linux\/[a-z0-9_]+(?:\/v\d+)?$/.test(p)))
  ) {
    throw new Failure("Check the Buildx builder name and Linux platform list.");
  }
  let context, file;
  try {
    context = NodeFS.realpathSync(o.context ?? ".");
    if (o.file !== undefined) file = NodeFS.realpathSync(o.file);
    if (!NodeFS.statSync(context).isDirectory() || (file && !NodeFS.statSync(file).isFile()))
      throw new Error();
  } catch {
    throw new Failure("Expected a local build directory and Dockerfile.");
  }
  if (app?.env && Object.keys(app.env).length) {
    const path = NodePath.relative(context, NodeFS.realpathSync(o.app));
    if (!NodePath.isAbsolute(path) && !path.startsWith(".." + NodePath.sep)) {
      throw new Failure("Keep app JSON containing runtime variables outside the build context.");
    }
  }

  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "p0s-build-"));
  try {
    const metadata = NodePath.join(dir, "metadata.json");
    const args = ["buildx", "build", "--push", "--tag", o.image, "--metadata-file", metadata];
    if (o.builder) args.push("--builder", o.builder);
    if (o.platform) args.push("--platform", o.platform);
    if (file) args.push("--file", file);
    args.push(context);
    const dockerEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => !/^P0S_/i.test(key)),
    );
    const result = docker("docker", args, { env: dockerEnv, stdio: "ignore" });
    if (result.status !== 0)
      throw new Failure(
        "Buildx failed. Check Docker, the builder, Dockerfile and registry push access.",
      );
    let digest;
    try {
      digest = JSON.parse(NodeFS.readFileSync(metadata, "utf8"))["containerimage.digest"];
    } catch {
      throw new Failure("Missing or invalid Buildx metadata.");
    }
    if (typeof digest !== "string" || !digestPattern.test(digest)) {
      throw new Failure("Buildx did not return a valid image digest.");
    }
    return repo + "@" + digest;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

async function deploy({ app, url, token }, image, request) {
  const body = JSON.stringify({ ...app, source: { _tag: "image", image } });
  if (Buffer.byteLength(body) > 65536)
    throw new Failure("The deployment exceeds p0server's 64 KiB limit.");
  let response;
  try {
    response = await request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(310_000),
    });
  } catch {
    throw new Failure(
      "Could not confirm deployment. Check HTTPS and the app on p0server before retrying.",
    );
  }
  if (!response.ok)
    throw new Failure(`p0server returned HTTP ${response.status}. Check the app on p0server.`);
  const result = await response.json().catch(() => null);
  if (result?.name !== app.name || result.image !== image) {
    throw new Failure("p0server did not confirm the requested app and image.");
  }
}

export async function offload(args, env, docker = NodeChildProcess.spawnSync, request = fetch) {
  const o = options(args);
  if (o.help) return usage;
  if (
    !o.image ||
    (o["build-only"] ? o.app !== undefined || o["deploy-only"] : !o.app) ||
    (o["deploy-only"] && [o.builder, o.platform, o.context, o.file].some((v) => v !== undefined))
  ) {
    throw new Failure(usage);
  }
  const repo = repository(o.image, o["deploy-only"]);
  const target = o["build-only"] ? null : deployment(o.app, env);
  const image = o["deploy-only"] ? o.image : build(o, repo, env, docker, target?.app);
  if (target) await deploy(target, image, request);
  return image;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await offload(process.argv.slice(2), process.env));
  } catch (error) {
    console.error(
      error instanceof Failure ? error.message : "Offload failed. Check local files and Docker.",
    );
    process.exitCode = 1;
  }
}
