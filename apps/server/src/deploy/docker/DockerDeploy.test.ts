import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type DeployAccount,
  type DockerHealth,
  type DockerUsage,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { DeployWorkspace } from "../DeployService.ts";
import { DeployStore } from "../DeployStore.ts";
import * as DockerDeploy from "./DockerDeploy.ts";
import {
  type DockerContainer,
  DockerEngine,
  DockerEngineError,
  type DockerRunSpec,
  mergeLogs,
  parseSize,
  parseStats,
  runArgs,
  toContainer,
} from "./DockerEngine.ts";

const USAGE: DockerUsage = {
  cpuPercent: 1.5,
  memoryBytes: 1024,
  memoryLimitBytes: 4096,
  networkRxBytes: 10,
  networkTxBytes: 20,
  pids: 3,
};

/** A host port the fake engine refuses to bind. */
const TAKEN_PORT = 9;

/** An in-memory Docker Engine: containers by name, images by reference. */
const makeFakeEngine = () => {
  const containers = new Map<string, DockerContainer>();
  const images = new Map<string, { id: string; exposedPorts: ReadonlyArray<number> }>();
  const runs: Array<DockerRunSpec> = [];
  const builds: Array<{ context: string; dockerfile: string; tag: string }> = [];
  const imageCleanups: Array<{ label: string; keep: ReadonlyArray<string> }> = [];
  const stops: Array<string> = [];
  /** How the next container to run starts, and the health it reports on each later inspect. */
  const startup: { next: Partial<DockerContainer> | null; health: Array<DockerHealth> } = {
    next: null,
    health: [],
  };
  let nextId = 1;
  let nextPort = 40_000;
  const byNameOrId = (key: string) =>
    containers.get(key) ?? [...containers.values()].find((container) => container.id === key);
  const missing = (key: string) =>
    new DockerEngineError({ message: `No such container: ${key}`, unavailable: false });
  const engine = DockerEngine.of({
    version: Effect.succeed("29.0.0"),
    listByLabel: (label) =>
      Effect.sync(() => [...containers.values()].filter((container) => label in container.labels)),
    inspect: (key) =>
      Effect.sync(() => {
        const found = byNameOrId(key);
        const health =
          found?.health === "starting" || found?.health === "healthy"
            ? startup.health.shift()
            : undefined;
        if (found === undefined || health === undefined) return Option.fromNullishOr(found);
        const updated = { ...found, health };
        containers.set(found.name, updated);
        return Option.some(updated);
      }),
    imageInfo: (ref) =>
      Effect.sync(() => {
        const byRef = images.get(ref);
        if (byRef) return Option.some(byRef);
        return Option.fromNullishOr([...images.values()].find((image) => image.id === ref));
      }),
    pull: (image) =>
      images.has(image)
        ? Effect.void
        : Effect.fail(new DockerEngineError({ message: "pull access denied", unavailable: false })),
    build: (input) =>
      Effect.sync(() => {
        builds.push(input);
        images.set(input.tag, { id: `sha256:built${builds.length}`, exposedPorts: [3000] });
      }),
    run: (spec) =>
      Effect.gen(function* () {
        if (containers.has(spec.name)) {
          return yield* new DockerEngineError({ message: "Conflict", unavailable: false });
        }
        if (spec.port?.host === TAKEN_PORT) {
          return yield* new DockerEngineError({ message: "port is taken", unavailable: false });
        }
        runs.push(spec);
        const image =
          images.get(spec.image) ?? [...images.values()].find((i) => i.id === spec.image);
        const id = `c${String(nextId++).padStart(12, "0")}`;
        containers.set(spec.name, {
          id,
          name: spec.name,
          image: spec.image,
          imageId: image?.id ?? "sha256:unknown",
          labels: spec.labels,
          env: ["PATH=/usr/bin", ...Object.entries(spec.env).map(([k, v]) => `${k}=${v}`)],
          state: "running",
          health: "none",
          healthLog: [],
          restartCount: 0,
          exitCode: 0,
          error: "",
          port:
            spec.port === null
              ? null
              : { container: spec.port.container, host: spec.port.host ?? nextPort++ },
          ...startup.next,
        });
        startup.next = null;
        return id;
      }),
    start: (key) =>
      Effect.suspend(() => {
        const found = byNameOrId(key);
        if (!found) return Effect.fail(missing(key));
        containers.set(found.name, { ...found, state: "running" });
        return Effect.void;
      }),
    stop: (key) =>
      Effect.suspend(() => {
        const found = byNameOrId(key);
        if (!found) return Effect.fail(missing(key));
        stops.push(found.id);
        containers.set(found.name, { ...found, state: "exited", exitCode: 143 });
        return Effect.void;
      }),
    rename: (key, name) =>
      Effect.suspend(() => {
        const found = byNameOrId(key);
        if (!found || containers.has(name)) return Effect.fail(missing(key));
        containers.delete(found.name);
        containers.set(name, { ...found, name });
        return Effect.void;
      }),
    remove: (key) =>
      Effect.suspend(() => {
        const found = byNameOrId(key);
        if (!found) return Effect.fail(missing(key));
        containers.delete(found.name);
        return Effect.void;
      }),
    removeImages: (label, keep) => Effect.sync(() => void imageCleanups.push({ label, keep })),
    logs: (_key, lines) =>
      Effect.succeed(Array.from({ length: 1_000 }, (_, i) => `line ${i}`).slice(-lines)),
    stats: () => Effect.succeed(USAGE),
  });
  return { engine, containers, images, runs, builds, imageCleanups, stops, startup };
};

const dockerAccount: DeployAccount = {
  id: "docker-account",
  pluginId: "docker",
  label: null,
  teamId: null,
  profileIds: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const setup = (options: {
  readonly accounts: ReadonlyArray<DeployAccount>;
  readonly projectRoot?: string;
  /** Whether the bundled Docker plugin is running; on unless a test turns it off. */
  readonly pluginActive?: boolean;
  /** Startup check timings; no settling by default so tests need no clock. */
  readonly startupCheck?: { settleMs: number; limitMs: number; intervalMs: number };
}) => {
  const fake = makeFakeEngine();
  fake.images.set("nginx:1.27", { id: "sha256:nginx1", exposedPorts: [80, 443] });
  const layer = DockerDeploy.layer.pipe(
    Layer.provide(Layer.succeed(DockerEngine, fake.engine)),
    Layer.provide(Layer.mock(DeployStore)({ listAccounts: Effect.succeed(options.accounts) })),
    Layer.provide(
      Layer.succeed(
        DeployWorkspace,
        DeployWorkspace.of({
          thread: () => Effect.succeed(null),
          projectRoot: () => Effect.succeed(options.projectRoot ?? null),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.tap((context) =>
      Context.get(context, DockerDeploy.DockerDeploy).setPluginActive(options.pluginActive ?? true),
    ),
    Layer.merge(
      Layer.succeed(
        DockerDeploy.DockerStartupCheck,
        options.startupCheck ?? { settleMs: 0, limitMs: 0, intervalMs: 0 },
      ),
    ),
  );
  return { fake, layer };
};

const reasonOf = <A>(
  effect: Effect.Effect<A, { readonly reason: string }, DockerDeploy.DockerDeploy>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("DockerDeploy", () => {
  it.effect("stays off until a Docker account is added and enabled", () => {
    const { fake, layer } = setup({ accounts: [{ ...dockerAccount, enabled: false }] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      const list = yield* docker.list;
      assert.deepStrictEqual(list.engine, {
        available: true,
        version: "29.0.0",
        enabled: false,
        message: null,
      });
      assert.deepStrictEqual(list.apps, []);
      assert.strictEqual(
        yield* reasonOf(
          docker.deploy({ name: "web", source: { _tag: "image", image: "nginx:1.27" } }),
        ),
        "disabled",
      );
      assert.strictEqual(
        yield* reasonOf(docker.act({ name: "web", action: "remove" })),
        "disabled",
      );
      assert.strictEqual(fake.runs.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stays off while the Docker plugin is turned off, even with an account", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount], pluginActive: false });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      assert.isFalse((yield* docker.engineStatus).enabled);
      assert.strictEqual(
        yield* reasonOf(
          docker.deploy({ name: "web", source: { _tag: "image", image: "nginx:1.27" } }),
        ),
        "disabled",
      );
      yield* docker.setPluginActive(true);
      assert.isTrue((yield* docker.engineStatus).enabled);
      yield* docker.deploy({ name: "web", source: { _tag: "image", image: "nginx:1.27" } });
      assert.strictEqual(fake.runs.length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "deploys an image on loopback with its own labels and keeps settings on redeploy",
    () => {
      const { fake, layer } = setup({ accounts: [dockerAccount] });
      return Effect.gen(function* () {
        const docker = yield* DockerDeploy.DockerDeploy;
        const app = yield* docker.deploy({
          name: "web",
          source: { _tag: "image", image: "nginx:1.27" },
          env: { GREETING: "hi" },
        });
        assert.strictEqual(app.name, "web");
        assert.strictEqual(app.port, 80, "the image's first EXPOSE");
        assert.strictEqual(app.localUrl, "http://127.0.0.1:40000");
        assert.isFalse(app.canRollback);
        const first = fake.runs[0];
        assert.strictEqual(first?.name, "p0code-web");
        assert.strictEqual(first?.labels[DockerDeploy.LABEL_APP], "web");
        assert.deepStrictEqual(first?.env, { GREETING: "hi" });

        // A new image under the same tag: redeploy pulls it and keeps port and variables.
        fake.images.set("nginx:1.27", { id: "sha256:nginx2", exposedPorts: [80] });
        // Docker keeps the image the tag used to name, by id.
        fake.images.set("sha256:nginx1", { id: "sha256:nginx1", exposedPorts: [80, 443] });
        const redeployed = yield* docker.act({ name: "web", action: "redeploy" });
        assert.strictEqual(redeployed?.localUrl, "http://127.0.0.1:40000");
        assert.isTrue(redeployed?.canRollback);
        assert.deepStrictEqual(fake.runs[1]?.env, { GREETING: "hi" });
        assert.deepStrictEqual(fake.runs[1]?.port, { container: 80, host: 40000 });
        assert.strictEqual(fake.containers.size, 1);

        // Rollback runs the earlier image; rolling back again goes forward.
        yield* docker.act({ name: "web", action: "rollback" });
        assert.strictEqual(fake.runs[2]?.image, "sha256:nginx1");
        yield* docker.act({ name: "web", action: "rollback" });
        assert.strictEqual(fake.runs[3]?.image, "sha256:nginx2");

        const listed = yield* docker.list;
        assert.deepStrictEqual(
          listed.apps.map((entry) => entry.name),
          ["web"],
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps the running container when its replacement cannot start", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      const source = { _tag: "image", image: "nginx:1.27" } as const;
      const first = yield* docker.deploy({ name: "web", source });
      assert.strictEqual(
        yield* reasonOf(docker.deploy({ name: "web", source, hostPort: TAKEN_PORT })),
        "failed",
      );
      const kept = fake.containers.get("p0code-web");
      assert.strictEqual(kept?.id.slice(0, 12), first.containerId);
      assert.strictEqual(kept?.state, "running");
      assert.strictEqual(fake.containers.size, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the running container when its replacement crashes right away", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      const source = { _tag: "image", image: "nginx:1.27" } as const;
      yield* docker.deploy({ name: "web", source });
      const firstId = fake.containers.get("p0code-web")?.id;
      fake.startup.next = { state: "restarting", restartCount: 1, exitCode: 1 };
      const error = yield* docker.act({ name: "web", action: "redeploy" }).pipe(Effect.flip);
      assert.strictEqual(error.reason, "failed");
      assert.include(error.message, "stopped right after it started (exit code 1)");
      assert.include(error.message, "line 999", "the crashed container's logs");
      const kept = fake.containers.get("p0code-web");
      assert.strictEqual(kept?.id, firstId);
      assert.strictEqual(kept?.state, "running");
      assert.strictEqual(kept?.port?.host, 40000);
      assert.strictEqual(fake.containers.size, 1);

      // A first deploy that crashes leaves nothing behind to restart forever.
      fake.startup.next = { state: "exited", exitCode: 2 };
      assert.strictEqual(yield* reasonOf(docker.deploy({ name: "api", source })), "failed");
      assert.isFalse(fake.containers.has("p0code-api"));
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits for a health check before removing the previous container", () => {
    const { fake, layer } = setup({
      accounts: [dockerAccount],
      startupCheck: { settleMs: 2, limitMs: 5, intervalMs: 1 },
    });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const docker = yield* DockerDeploy.DockerDeploy;
          const source = { _tag: "image", image: "nginx:1.27" } as const;
          yield* docker.deploy({ name: "web", source });
          const runningId = () => fake.containers.get("p0code-web")?.id;
          const firstId = runningId();

          fake.startup.next = { health: "starting" };
          fake.startup.health = ["starting", "unhealthy"];
          const unhealthy = yield* docker.deploy({ name: "web", source }).pipe(Effect.flip);
          assert.include(unhealthy.message, "failed its health check");
          assert.strictEqual(runningId(), firstId);
          assert.strictEqual(fake.containers.get("p0code-web")?.state, "running");

          fake.startup.next = { health: "starting" };
          fake.startup.health = ["healthy", "unhealthy"];
          yield* docker.deploy({ name: "web", source }).pipe(Effect.flip);
          assert.strictEqual(runningId(), firstId);

          // Still starting when the limit runs out counts as a failed start.
          fake.startup.next = { health: "starting" };
          fake.startup.health = [];
          const slow = yield* docker.deploy({ name: "web", source }).pipe(Effect.flip);
          assert.include(slow.message, "did not pass its health check");
          assert.strictEqual(runningId(), firstId);

          fake.startup.next = { health: "starting" };
          fake.startup.health = ["starting", "starting", "healthy"];
          const healthy = yield* docker.deploy({ name: "web", source });
          assert.strictEqual(healthy.health, "healthy");
          assert.notStrictEqual(runningId(), firstId);
          assert.strictEqual(fake.containers.size, 1);
        }).pipe(Effect.provide(layer)),
      );
      yield* TestClock.adjust(30);
      yield* Fiber.join(fiber);
    });
  });

  it.effect("keeps pinned and Docker-picked ports as they were on redeploy and rollback", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      const source = { _tag: "image", image: "nginx:1.27" } as const;
      yield* docker.deploy({ name: "auto", source });
      yield* docker.deploy({ name: "pinned", source, port: 443, hostPort: 8080 });
      // A new image under the tag, so there is something to roll back to.
      fake.images.set("nginx:1.27", { id: "sha256:nginx2", exposedPorts: [8000] });
      fake.images.set("sha256:nginx1", { id: "sha256:nginx1", exposedPorts: [80, 443] });

      // Stopped, a Docker-picked port is not pinned to the address it last had.
      yield* docker.act({ name: "auto", action: "stop" });
      yield* docker.act({ name: "pinned", action: "stop" });
      yield* docker.act({ name: "auto", action: "redeploy" });
      assert.deepStrictEqual(fake.runs.at(-1)?.port, { container: 8000, host: null });
      yield* docker.act({ name: "pinned", action: "redeploy" });
      assert.deepStrictEqual(fake.runs.at(-1)?.port, { container: 443, host: 8080 });

      // Rolling back follows the earlier image's port; the new container starts beside the old
      // one because Docker picks a fresh address for it.
      const stopsBefore = fake.stops.length;
      const rolledBack = yield* docker.act({ name: "auto", action: "rollback" });
      assert.deepStrictEqual(fake.runs.at(-1)?.port, { container: 80, host: null });
      assert.strictEqual(fake.stops.length, stopsBefore);
      assert.isNotNull(rolledBack?.localUrl);
      yield* docker.act({ name: "pinned", action: "rollback" });
      assert.deepStrictEqual(fake.runs.at(-1)?.port, { container: 443, host: 8080 });

      // Containers from before the port labels keep the container port they had.
      const pinned = fake.containers.get("p0code-pinned");
      assert.isDefined(pinned);
      if (pinned === undefined) return;
      const {
        "dev.p0code.deploy.port": _port,
        "dev.p0code.deploy.hostport": _host,
        ...legacy
      } = pinned.labels;
      fake.containers.set(pinned.name, { ...pinned, state: "exited", labels: legacy });
      yield* docker.act({ name: "pinned", action: "redeploy" });
      assert.deepStrictEqual(fake.runs.at(-1)?.port, { container: 443, host: 8080 });
      fake.containers.set("p0code-pinned.old", {
        ...pinned,
        id: "prior",
        name: "p0code-pinned.old",
      });
      yield* docker.act({ name: "pinned", action: "redeploy" }).pipe(Effect.flip);
      assert.strictEqual(fake.containers.get("p0code-pinned.old")?.id, "prior");
    }).pipe(Effect.provide(layer));
  });

  it.effect("never touches containers it did not create", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    const foreign: DockerContainer = {
      id: "foreign000001",
      name: "p0code-db",
      image: "postgres",
      imageId: "sha256:pg",
      labels: {},
      env: [],
      state: "running",
      health: "none",
      healthLog: [],
      restartCount: 0,
      exitCode: 0,
      error: "",
      port: null,
    };
    fake.containers.set(foreign.name, foreign);
    // A copied label on a container with another name does not make it ours either.
    fake.containers.set("someone-else", {
      ...foreign,
      id: "foreign000002",
      name: "someone-else",
      labels: { [DockerDeploy.LABEL_APP]: "db" },
    });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      assert.strictEqual(
        yield* reasonOf(
          docker.deploy({ name: "db", source: { _tag: "image", image: "nginx:1.27" } }),
        ),
        "not-ours",
      );
      assert.strictEqual(yield* reasonOf(docker.act({ name: "db", action: "remove" })), "not-ours");
      assert.strictEqual(yield* reasonOf(docker.inspect("db")), "not-ours");
      assert.deepStrictEqual((yield* docker.list).apps, []);
      assert.strictEqual(fake.containers.size, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects variable values that would break the env file", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      assert.strictEqual(
        yield* reasonOf(
          docker.deploy({
            name: "web",
            source: { _tag: "image", image: "nginx:1.27" },
            env: { A: "1\nB=2" },
          }),
        ),
        "invalid",
      );
      assert.strictEqual(fake.runs.length, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("builds only from folders and Dockerfiles inside the project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "p0-docker-test-" });
      const root = path.join(base, "project");
      yield* fs.makeDirectory(path.join(root, "api"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "api", "Dockerfile"), "FROM scratch\n");
      yield* fs.writeFileString(path.join(base, "Dockerfile"), "FROM scratch\n");
      yield* fs.symlink(
        path.join(base, "Dockerfile"),
        path.join(root, "api", "Outside.Dockerfile"),
      );
      const { fake, layer } = setup({ accounts: [dockerAccount], projectRoot: root });
      const projectId = ProjectId.make("project-1");
      const realRoot = yield* fs.realPath(root);
      yield* Effect.gen(function* () {
        const docker = yield* DockerDeploy.DockerDeploy;
        assert.strictEqual(
          yield* reasonOf(
            docker.deploy({ name: "api", source: { _tag: "project", projectId, directory: ".." } }),
          ),
          "invalid",
        );
        assert.strictEqual(
          yield* reasonOf(
            docker.deploy({
              name: "api",
              source: {
                _tag: "project",
                projectId,
                directory: "api",
                dockerfile: "Outside.Dockerfile",
              },
            }),
          ),
          "invalid",
        );
        const app = yield* docker.deploy({
          name: "api",
          source: { _tag: "project", projectId, directory: "api" },
        });
        assert.deepStrictEqual(
          fake.builds.map((build) => [build.context, build.dockerfile]),
          [[path.join(realRoot, "api"), path.join(realRoot, "api", "Dockerfile")]],
        );
        assert.strictEqual(app.sourceKind, "project");
        assert.strictEqual(app.port, 3000);
        // Redeploy rebuilds the same folder and keeps only the new and the rollback image.
        yield* docker.act({ name: "api", action: "redeploy" });
        assert.strictEqual(fake.builds.length, 2);
        assert.strictEqual(fake.builds[1]?.context, path.join(realRoot, "api"));
        assert.deepStrictEqual(fake.imageCleanups.at(-1), {
          label: `${DockerDeploy.LABEL_APP}=api`,
          keep: ["sha256:built2", "sha256:built1"],
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports status, usage and bounded logs, then stops and removes", () => {
    const { fake, layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      yield* docker.deploy({ name: "web", source: { _tag: "image", image: "nginx:1.27" } });
      const detail = yield* docker.inspect("web");
      assert.deepStrictEqual(detail.usage, USAGE);
      assert.strictEqual(detail.app.state, "running");
      const logs = yield* docker.logs({ name: "web", lines: 3 });
      assert.deepStrictEqual(logs, {
        lines: ["line 997", "line 998", "line 999"],
        truncated: false,
      });

      const stopped = yield* docker.act({ name: "web", action: "stop" });
      assert.strictEqual(stopped?.state, "exited");
      assert.isNull(stopped?.localUrl);
      assert.isNull((yield* docker.inspect("web")).usage);
      assert.isNull(yield* docker.act({ name: "web", action: "remove" }));
      assert.strictEqual(fake.containers.size, 0);
      assert.deepStrictEqual(fake.imageCleanups.at(-1), {
        label: `${DockerDeploy.LABEL_APP}=web`,
        keep: [],
      });
      assert.strictEqual(yield* reasonOf(docker.inspect("web")), "not-found");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the pull error when an image is neither pullable nor local", () => {
    const { layer } = setup({ accounts: [dockerAccount] });
    return Effect.gen(function* () {
      const docker = yield* DockerDeploy.DockerDeploy;
      const error = yield* docker
        .deploy({ name: "web", source: { _tag: "image", image: "ghcr.io/nope/nope:1" } })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "failed");
      assert.include(error.message, "pull access denied");
    }).pipe(Effect.provide(layer));
  });
});

describe("DockerEngine helpers", () => {
  it("builds run arguments with fixed safety flags and loopback-only ports", () => {
    const args = runArgs(
      {
        name: "p0code-web",
        image: "nginx:1.27",
        labels: { [DockerDeploy.LABEL_APP]: "web" },
        env: { A: "1" },
        port: { container: 80, host: null },
      },
      "/tmp/env",
    );
    assert.deepStrictEqual(args.slice(-2), ["--", "nginx:1.27"]);
    assert.include(args.join(" "), "--security-opt no-new-privileges");
    assert.include(args.join(" "), "--publish 127.0.0.1::80");
    assert.include(args.join(" "), "--env-file /tmp/env");
    assert.notInclude(args.join(" "), "A=1", "values never reach argv");
    for (const forbidden of [
      "--privileged",
      "--volume",
      "-v",
      "--network",
      "--pid",
      "--cap-add",
      "--mount",
    ]) {
      assert.notInclude(args, forbidden);
    }
  });

  it("parses docker stats sizes and percentages", () => {
    assert.strictEqual(parseSize("12.5MiB"), 13_107_200);
    assert.strictEqual(parseSize("1.2kB"), 1_200);
    assert.strictEqual(parseSize("0B"), 0);
    assert.deepStrictEqual(
      parseStats(
        '{"CPUPerc":"0.15%","MemUsage":"3.5MiB / 1GiB","NetIO":"1.2kB / 126B","PIDs":"2","Name":"x"}',
      ),
      Option.some({
        cpuPercent: 0.15,
        memoryBytes: 3_670_016,
        memoryLimitBytes: 1_073_741_824,
        networkRxBytes: 1_200,
        networkTxBytes: 126,
        pids: 2,
      }),
    );
    assert.isTrue(Option.isNone(parseStats("not json")));
  });

  it("merges stdout and stderr logs in time order and keeps the newest", () => {
    const stdout = "2026-01-01T00:00:01.000Z out a\n2026-01-01T00:00:03.000Z out b\n";
    const stderr = "2026-01-01T00:00:02.000Z err a\n";
    assert.deepStrictEqual(mergeLogs(stdout, stderr, 2), [
      "2026-01-01T00:00:02.000Z err a",
      "2026-01-01T00:00:03.000Z out b",
    ]);
  });
});

describe("published port", () => {
  it("is the published one, not the first exposed one", () => {
    const binding = [{ HostIp: "127.0.0.1", HostPort: "32768" }];
    const raw = {
      Id: "c1",
      Name: "/web",
      Image: "sha256:x",
      Config: { Image: "nginx", Labels: {}, Env: [] },
      State: { Status: "running", ExitCode: 0, Error: "" },
      RestartCount: 0,
      NetworkSettings: { Ports: { "80/tcp": null, "443/tcp": binding } },
      HostConfig: { PortBindings: { "443/tcp": binding } },
    };
    assert.deepStrictEqual(toContainer(raw).port, { container: 443, host: 32768 });
  });
});
