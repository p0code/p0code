#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const usage = `Usage: node offload-build.mjs --image REGISTRY/REPO:TAG (--app FILE | --build-only)
       node offload-build.mjs --deploy-only --image REGISTRY/REPO@sha256:DIGEST --app FILE
       node offload-build.mjs --preset FILE [--build-only --tag TAG | --deploy-only --region NAME --image REGISTRY/REPO@sha256:DIGEST]
A preset alone prints a local preview. Deployment requires an existing app in the selected region.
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
        preset: string,
        tag: string,
        region: string,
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

function adminOrigin(value) {
  const host =
    typeof value === "string" && /^https:\/\/([^/]+)\/?$/i.exec(value)?.[1]?.toLowerCase();
  return host && validHost(host) ? new URL(value).origin : null;
}

function deployment(app, env) {
  const origin = adminOrigin(env.P0S_URL);
  if (!origin) {
    throw new Failure(
      "Set P0S_URL to an HTTPS admin origin without credentials, paths or query strings.",
    );
  }
  if (!env.P0S_TOKEN || !/^[\x21-\x7e]+$/.test(env.P0S_TOKEN)) {
    throw new Failure("Set P0S_TOKEN to a p0server API token.");
  }
  return { url: new URL("/api/deploy/docker/apps", origin), app, token: env.P0S_TOKEN };
}

function validAppName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(name);
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function readApp(file) {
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
    !validAppName(app?.name) ||
    Object.keys(app).some((key) => !fields.includes(key)) ||
    [app.port, app.hostPort].some((p) => p != null && !validPort(p)) ||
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
  return app;
}

function validateBuilder(o) {
  if (
    (o.builder !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(o.builder)) ||
    (o.platform !== undefined &&
      !o.platform.split(",").every((p) => /^linux\/[a-z0-9_]+(?:\/v\d+)?$/.test(p)))
  ) {
    throw new Failure("Check the Buildx builder name and Linux platform list.");
  }
}

function build(o, repo, env, docker, app) {
  validateBuilder(o);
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

function readPreset(file) {
  let preset;
  try {
    preset = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch {
    throw new Failure("Cannot read --preset as JSON.");
  }
  const fields = ["builder", "platform", "repository", "app", "port", "hostname", "regions"];
  if (
    !validAppName(preset?.app) ||
    Object.keys(preset).some((key) => !fields.includes(key)) ||
    !validPort(preset.port) ||
    typeof preset.builder !== "string" ||
    typeof preset.platform !== "string" ||
    typeof preset.repository !== "string" ||
    (preset.hostname !== undefined &&
      (typeof preset.hostname !== "string" ||
        !preset.hostname.includes(".") ||
        preset.hostname.includes(":") ||
        !validHost(preset.hostname)))
  ) {
    throw new Failure("Check the preset fields. Never include credentials or runtime variables.");
  }
  validateBuilder(preset);
  repository(preset.repository + ":check", false);
  const regions = preset.regions;
  if (
    !regions ||
    Array.isArray(regions) ||
    typeof regions !== "object" ||
    Object.keys(regions).length < 1 ||
    Object.keys(regions).length > 8 ||
    Object.entries(regions).some(([name, url]) => !label.test(name) || !adminOrigin(url)) ||
    new Set(Object.values(regions).map(adminOrigin)).size !== Object.keys(regions).length
  ) {
    throw new Failure("Provide one to eight named regions with distinct HTTPS admin origins.");
  }
  return preset;
}

async function verifyApp({ url, app, token }, hostname, request) {
  let current;
  try {
    const response = await request(new URL(url.href + "/" + app.name), {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) current = (await response.json()).app;
  } catch {
    // Never print the service response, which may include private app settings.
  }
  if (current?.name !== app.name)
    throw new Failure("Could not confirm the existing app in this region.");
  if (
    hostname &&
    URL.parse(current.url)?.hostname !== hostname &&
    !(Array.isArray(current.domains) && current.domains.includes(hostname))
  ) {
    throw new Failure(
      "The preset hostname is missing from this app. Check custom domains in p0server.",
    );
  }
}

async function runPreset(o, env, docker, request) {
  const preset = readPreset(o.preset);
  const allowed = o["build-only"]
    ? ["preset", "build-only", "tag", "context", "file"]
    : o["deploy-only"]
      ? ["preset", "deploy-only", "region", "image"]
      : ["preset"];
  if (Object.keys(o).some((key) => !allowed.includes(key))) throw new Failure(usage);
  if (o["build-only"]) {
    if (!o.tag) throw new Failure(usage);
    const image = preset.repository + ":" + o.tag;
    const repo = repository(image, false);
    return build(
      { ...o, image, builder: preset.builder, platform: preset.platform },
      repo,
      env,
      docker,
    );
  }
  if (!o["deploy-only"]) return JSON.stringify(preset, null, 2);
  if (!o.region || !Object.hasOwn(preset.regions, o.region))
    throw new Failure("Choose a preset region with --region.");
  if (repository(o.image, true) !== preset.repository)
    throw new Failure("The image must belong to the preset repository.");
  const target = deployment({ name: preset.app, port: preset.port }, env);
  if (target.url.origin !== adminOrigin(preset.regions[o.region])) {
    throw new Failure(
      "P0S_URL does not match the selected region. Check the admin origin and token.",
    );
  }
  await verifyApp(target, preset.hostname, request);
  await deploy(target, o.image, request);
  return o.image;
}

export async function offload(args, env, docker = NodeChildProcess.spawnSync, request = fetch) {
  const o = options(args);
  if (o.help) return usage;
  if (o.preset !== undefined) return runPreset(o, env, docker, request);
  if (o.tag !== undefined || o.region !== undefined) throw new Failure(usage);
  if (
    !o.image ||
    (o["build-only"] ? o.app !== undefined || o["deploy-only"] : !o.app) ||
    (o["deploy-only"] && [o.builder, o.platform, o.context, o.file].some((v) => v !== undefined))
  ) {
    throw new Failure(usage);
  }
  const repo = repository(o.image, o["deploy-only"]);
  const target = o["build-only"] ? null : deployment(readApp(o.app), env);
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
