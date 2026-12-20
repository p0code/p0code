import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import { type DeployProviderStorage } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";
import { unzipSync } from "fflate";

import { createDokployDeployProvider } from "./index.ts";
import { packProject } from "./pack.ts";

// API fixtures follow Dokploy commit 740b8c1. Exact router/schema source links are in docs/user/deploy-dokploy.md.
const account = { accountId: "test-account", teamId: "https://dokploy.example.com" };
const token = "test_dokploy_key_never_print_0123456789";
const fixture = (
  handler: (request: HttpClientRequest.HttpClientRequest) => Response | Promise<Response>,
) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const stored = new Map<string, string>();
  const storage: DeployProviderStorage = {
    get: (key) =>
      Effect.sync(() => {
        assert.match(key, /^[a-f0-9]{64}$/);
        return Option.fromUndefinedOr(stored.get(key));
      }),
    set: (key, value) =>
      Effect.sync(() => {
        assert.match(key, /^[a-f0-9]{64}$/);
        stored.set(key, value);
      }),
    remove: (key) =>
      Effect.sync(() => {
        assert.match(key, /^[a-f0-9]{64}$/);
        stored.delete(key);
      }),
  };
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
      assert.equal(Option.getOrUndefined(init)?.redirect, "manual");
      assert.equal(request.headers["x-api-key"], token);
      requests.push(request);
      return yield* Effect.tryPromise({
        try: async () => HttpClientResponse.fromWeb(request, await handler(request)),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      });
    }),
  );
  return {
    storage,
    stored,
    requests,
    layer: Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(HttpClient.HttpClient, client),
    ),
  };
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const body = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : undefined;

describe("Dokploy deploy provider", () => {
  it.effect("validates URLs before sending a key and only stores validated credentials", () => {
    const test = fixture(() => json([]));
    return Effect.gen(function* () {
      const provider = yield* createDokployDeployProvider({ storage: test.storage });
      for (const url of [
        "invalid",
        "http://remote.example.com",
        "https://user:pass@example.com",
        "https://example.com/path",
        "https://example.com/?key=secret",
        "file:///tmp/test",
      ]) {
        const result = yield* provider
          .link({ account: { ...account, teamId: url }, token })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
      }
      assert.equal(test.requests.length, 0);
      assert.equal(test.stored.size, 0);
      yield* provider.link({ account, token });
      assert.equal((yield* provider.status(account)).state, "linked");
      assert.equal(test.requests[0]?.url, "https://dokploy.example.com/api/project.all");
      yield* provider.unlink(account);
      assert.equal((yield* provider.status(account)).state, "unlinked");
      yield* provider.link({ account: { ...account, teamId: "http://127.0.0.1:3000" }, token });
      assert.equal(test.requests.at(-1)?.url, "http://127.0.0.1:3000/api/project.all");
    }).pipe(Effect.provide(test.layer));
  });

  it.effect.each([
    [401, { message: token }, "API key"],
    [403, { message: token }, "permissions"],
    [404, { message: token }, "compatible Dokploy"],
    [302, { message: token }, "HTTP 302"],
    [500, { message: token }, "HTTP 500"],
    [200, { result: { data: [] } }, "unexpected response"],
  ] as const)("refuses unsafe or incompatible link response %s", ([status, payload, message]) => {
    const test = fixture(() => json(payload, status));
    return Effect.gen(function* () {
      const provider = yield* createDokployDeployProvider({ storage: test.storage });
      const result = yield* provider.link({ account, token }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.include(result.failure.message, message);
        assert.notInclude(JSON.stringify(result.failure), token);
      }
      assert.equal(test.stored.size, 0);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("marks a revoked key expired and allows relinking without signing out", () => {
    let revoked = false;
    const test = fixture(() => (revoked ? json({ message: token }, 401) : json([])));
    return Effect.gen(function* () {
      const provider = yield* createDokployDeployProvider({ storage: test.storage });
      yield* provider.link({ account, token });
      revoked = true;
      assert.equal((yield* provider.listProjects(account).pipe(Effect.result))._tag, "Failure");
      assert.equal((yield* provider.status(account)).state, "expired");
      revoked = false;
      yield* provider.link({ account, token });
      assert.equal((yield* provider.status(account)).state, "linked");
      assert.equal((yield* provider.listProjects(account))[0]?.id, "p0code:create");
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("reports unreachable servers without reflecting transport errors", () => {
    const test = fixture(() => {
      throw new Error(token);
    });
    return Effect.gen(function* () {
      const provider = yield* createDokployDeployProvider({ storage: test.storage });
      const result = yield* provider.link({ account, token }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.include(result.failure.message, "unreachable");
        assert.notInclude(JSON.stringify(result.failure), token);
      }
    }).pipe(Effect.provide(test.layer));
  });

  it.effect(
    "lists existing apps for linking and never creates one with the same name in the same project",
    () => {
      const writes: string[] = [];
      const test = fixture((request) => {
        const route = new URL(request.url).pathname;
        if (route === "/api/project.all")
          return json([
            {
              projectId: "site",
              name: "site",
              environments: [
                {
                  environmentId: "prod",
                  name: "production",
                  isDefault: true,
                  applications: [{ applicationId: "app-site", name: "site" }],
                },
              ],
            },
          ]);
        writes.push(route);
        return json(true);
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(root, "index.html"), "site");
        const provider = yield* createDokployDeployProvider({ storage: test.storage });
        yield* provider.link({ account, token });
        const projects = yield* provider.listProjects(account);
        assert.deepEqual(projects, [
          {
            id: "p0code:create",
            name: "Create an application for this project",
            kind: "docker-app",
            createsNew: true,
          },
          { id: "app-site", name: "site / production / site", appName: "site", kind: "docker-app" },
        ]);
        const result = yield* provider
          .deploy({
            account,
            target: { kind: "docker-app", id: "p0code:create" },
            source: { kind: "local-build", projectRoot: root, projectName: "site" },
            environment: "production",
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.include(result.failure.message, "site / production / site");
        assert.deepEqual(writes, []);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    },
  );

  it.effect(
    "uploads the working tree, reuses the application, and follows the exact deployment and its domain/logs",
    () => {
      let uploaded: string[] = [];
      let deployments: { deploymentId: string; status: "running" | "done"; createdAt: string }[] = [
        { deploymentId: "old", status: "done", createdAt: "2026-01-01T00:00:00Z" },
      ];
      let queued = false;
      const createdNames: unknown[] = [];
      let projectCreated = false;
      let appCreated = false;
      let logPoll = 0;
      const test = fixture(async (request) => {
        switch (new URL(request.url).pathname) {
          case "/api/project.all":
            return json(
              projectCreated
                ? [
                    {
                      projectId: "project-1",
                      name: "site",
                      environments: [
                        {
                          environmentId: "production",
                          name: "production",
                          isDefault: true,
                          applications: appCreated
                            ? [{ applicationId: "application-1", name: "site" }]
                            : [],
                        },
                      ],
                    },
                  ]
                : [],
            );
          case "/api/project.create":
            projectCreated = true;
            createdNames.push(body(request));
            return json({
              project: { projectId: "project-1", name: "site" },
              environment: { environmentId: "production", name: "production" },
            });
          case "/api/application.create":
            appCreated = true;
            createdNames.push(body(request));
            return json({ applicationId: "application-1", name: "site" });
          case "/api/application.saveBuildType":
            assert.deepEqual(body(request), {
              applicationId: "application-1",
              buildType: "dockerfile",
              dockerfile: "Dockerfile",
              dockerContextPath: ".",
              dockerBuildStage: null,
              herokuVersion: "24",
              railpackVersion: "0.15.4",
            });
            return json(true);
          case "/api/deployment.all":
            assert.include(UrlParams.toString(request.urlParams), "applicationId=application-1");
            return json(deployments);
          case "/api/application.dropDeployment": {
            assert.equal(request.body._tag, "FormData");
            if (request.body._tag !== "FormData") throw new Error("Expected multipart upload");
            assert.equal(request.body.formData.get("applicationId"), "application-1");
            const file = request.body.formData.get("zip");
            assert.instanceOf(file, Blob);
            if (!(file instanceof Blob)) throw new Error("Expected ZIP");
            uploaded = Object.keys(unzipSync(new Uint8Array(await file.arrayBuffer())));
            queued = true;
            return json(true);
          }
          case "/api/application.one":
            return json({
              applicationId: "application-1",
              domains: [{ host: "site.example.com", https: true, path: "/" }],
            });
          case "/api/deployment.readLogs":
            assert.include(UrlParams.toString(request.urlParams), "deploymentId=new");
            logPoll += 1;
            if (logPoll >= 2)
              deployments = deployments.map((item) => ({ ...item, status: "done" }));
            return json(logPoll === 1 ? `Building\n${token}\n` : `Building\n${token}\nDone\n`);
          default:
            throw new Error(`Unexpected route ${request.url}`);
        }
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(
          path.join(root, "Dockerfile"),
          "FROM scratch\nCOPY index.html /index.html\n",
        );
        yield* fs.writeFileString(path.join(root, "index.html"), "Hello Dokploy");
        yield* fs.writeFileString(path.join(root, ".env.local"), "secret");
        const provider = yield* createDokployDeployProvider({
          storage: test.storage,
          logsPollIntervalMs: 0,
        });
        assert.notInclude(provider.descriptor.supportedOperations ?? [], "rollback");
        yield* provider.link({ account, token });
        assert.equal((yield* provider.listProjects(account))[0]?.id, "p0code:create");
        const input = {
          account,
          target: { kind: "docker-app" as const, id: "p0code:create" },
          source: {
            kind: "local-build" as const,
            projectRoot: root,
            projectId: ProjectId.make("p0-project"),
          },
          environment: "production" as const,
        };
        const deployed = yield* provider.deploy(input);
        assert.equal(queued, true);
        assert.deepEqual(uploaded.sort(), ["Dockerfile", "index.html"]);
        assert.equal(deployed.url, "https://site.example.com/");
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: deployed.deploymentId }))
            .state,
          "queued",
        );
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        deployments.push({
          deploymentId: "new",
          status: "running",
          createdAt: "2026-01-02T00:00:00Z",
        });
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: deployed.deploymentId }))
            .state,
          "building",
        );
        deployments = deployments.map((item) => ({ ...item, status: "done" }));
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: deployed.deploymentId }))
            .state,
          "ready",
        );
        deployments = deployments.map((item) => ({ ...item, status: "running" }));
        assert.deepEqual(
          yield* provider
            .logs({ account, deploymentId: deployed.deploymentId, follow: true })
            .pipe(Stream.runCollect),
          ["Building", "[redacted]", "Done"],
        );
        assert.equal(logPoll, 3);
        yield* provider.deploy(input);
        assert.equal(createdNames.length, 2);
        assert.deepEqual(
          yield* provider.listDomains({
            account,
            target: { kind: "docker-app", id: "application-1" },
          }),
          [{ name: "site.example.com", url: "https://site.example.com/" }],
        );
        assert.deepEqual(
          yield* provider.listDomains({
            account,
            target: input.target,
            projectId: input.source.projectId,
            environment: "production",
          }),
          [{ name: "site.example.com", url: "https://site.example.com/" }],
        );
        const crossAccount = yield* provider
          .deploymentStatus({
            account: { accountId: "different" },
            deploymentId: deployed.deploymentId,
          })
          .pipe(Effect.result);
        assert.equal(crossAccount._tag, "Failure");
        assert.equal(
          (yield* provider.rollback({ account, target: input.target }).pipe(Effect.result))._tag,
          "Failure",
        );
        yield* provider.unlink(account);
        assert.equal(test.stored.size, 0);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    },
  );

  it.effect(
    "keeps uncertain uploads visible, tolerates domain failures, and recovers after queue expiry",
    () => {
      let uncertain = true;
      let row = false;
      const test = fixture((request) => {
        switch (new URL(request.url).pathname) {
          case "/api/project.all":
            return json([]);
          case "/api/deployment.all":
            return json(
              row
                ? [{ deploymentId: "second", status: "running", createdAt: "2026-12-13T00:00:00Z" }]
                : [],
            );
          case "/api/application.dropDeployment":
            if (uncertain) throw new Error(token);
            return json(true);
          case "/api/application.one":
            return json({ message: token }, 503);
          default:
            throw new Error("Existing application build configuration must stay untouched");
        }
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(root, "index.html"), "test");
        const provider = yield* createDokployDeployProvider({ storage: test.storage });
        yield* provider.link({ account, token });
        const input = {
          account,
          target: { kind: "docker-app" as const, id: "existing" },
          source: { kind: "local-build" as const, projectRoot: root },
          environment: "production" as const,
        };
        const first = yield* provider.deploy(input);
        const status = yield* provider.deploymentStatus({
          account,
          deploymentId: first.deploymentId,
        });
        assert.equal(status.state, "queued");
        assert.include(status.message ?? "", "confirmation was lost");
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        yield* TestClock.adjust("10 minutes");
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: first.deploymentId })).state,
          "error",
        );
        uncertain = false;
        const second = yield* provider.deploy(input);
        row = true;
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: second.deploymentId })).state,
          "building",
        );
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: first.deploymentId })).state,
          "error",
        );
        row = false;
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: second.deploymentId })).state,
          "error",
        );
        yield* provider.deploy(input);
        assert.equal(
          test.requests.some((request) => request.url.endsWith("saveBuildType")),
          false,
        );
        yield* provider.unlink(account);
        assert.equal(test.stored.size, 0);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    },
  );

  describe("slow queues and pruned records", () => {
    type Record = {
      deploymentId: string;
      status: "running" | "done" | "error" | "cancelled";
      createdAt: string;
    };
    const queueFixture = () => {
      const state = {
        records: [] as Record[],
        upload: "ok" as "ok" | "reject" | "lost",
        // Hold the next upload / domain lookup until released, to land other calls in between.
        hold: undefined as
          | { route: string; entered: () => void; release: Promise<void> }
          | undefined,
      };
      const test = fixture(async (request) => {
        const route = new URL(request.url).pathname;
        const hold = state.hold;
        if (hold?.route === route) {
          state.hold = undefined;
          hold.entered();
          await hold.release;
        }
        switch (route) {
          case "/api/project.all":
            return json([]);
          case "/api/deployment.all":
            return json(state.records);
          case "/api/application.dropDeployment":
            if (state.upload === "lost") throw new Error("connection reset");
            return state.upload === "reject" ? json({}, 400) : json(true);
          case "/api/application.one":
            return json({
              applicationId: "existing",
              domains: [{ host: "site.example.com", https: true, path: "api" }],
            });
          default:
            throw new Error("Unexpected route");
        }
      });
      return { state, test };
    };
    const job = (n: number, status: Record["status"] = "running"): Record => ({
      deploymentId: `job-${n}`,
      status,
      createdAt: `2026-12-14T00:0${n}:00Z`,
    });
    const setup = (test: ReturnType<typeof queueFixture>["test"]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(root, "index.html"), "test");
        const provider = yield* createDokployDeployProvider({ storage: test.storage });
        yield* provider.link({ account, token });
        const input = {
          account,
          target: { kind: "docker-app" as const, id: "existing" },
          source: { kind: "local-build" as const, projectRoot: root },
          environment: "production" as const,
        };
        const status = (deploymentId: string) =>
          provider.deploymentStatus({ account, deploymentId });
        return { provider, input, status };
      });

    it.effect("keeps a slow queue queued and gives records to uploads in order", () => {
      const { state, test } = queueFixture();
      return Effect.gen(function* () {
        const { provider, input, status } = yield* setup(test);
        const first = yield* provider.deploy(input);
        // A stored path without its leading slash still makes a real URL.
        assert.equal(first.url, "https://site.example.com/api");
        yield* TestClock.adjust("10 minutes");
        // Dokploy creates the record only when its worker starts the job; a busy queue is not a failure.
        const stalled = yield* status(first.deploymentId);
        assert.equal(stalled.state, "queued");
        assert.include(stalled.message ?? "", "waiting behind other builds");
        const second = yield* provider.deploy(input);
        yield* TestClock.adjust("10 minutes");
        const third = yield* provider.deploy(input);
        // Only the oldest upload has started: the newer ones must not take its record.
        state.records = [job(1)];
        assert.equal((yield* status(third.deploymentId)).state, "queued");
        assert.equal((yield* status(second.deploymentId)).state, "queued");
        assert.equal((yield* status(first.deploymentId)).state, "building");
        // Newest polled first, before the middle one has stored its record.
        state.records = [job(1, "done"), job(2), job(3)];
        assert.equal((yield* status(third.deploymentId)).state, "building");
        state.records = [job(1, "done"), job(2, "error"), job(3, "done")];
        assert.equal((yield* status(third.deploymentId)).state, "ready");
        assert.equal((yield* status(second.deploymentId)).state, "error");
        assert.equal((yield* status(first.deploymentId)).state, "ready");
        // Dokploy prunes old records; a deploy already seen finishing keeps its outcome.
        state.records = [job(3, "done")];
        const pruned = yield* status(first.deploymentId);
        assert.equal(pruned.state, "ready");
        assert.equal(pruned.message, undefined);
        assert.equal((yield* status(second.deploymentId)).state, "error");
        yield* provider.unlink(account);
        assert.equal(test.stored.size, 0);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });

    it.effect("gives an unpolled older upload its record even after the hour", () => {
      const { state, test } = queueFixture();
      return Effect.gen(function* () {
        const { provider, input, status } = yield* setup(test);
        const older = yield* provider.deploy(input);
        yield* TestClock.adjust("11 minutes");
        const newer = yield* provider.deploy(input);
        yield* TestClock.adjust("50 minutes");
        // Both jobs started while nobody was looking; the newer row is polled first.
        state.records = [job(1, "done"), job(2)];
        assert.equal((yield* status(newer.deploymentId)).state, "building");
        // Dokploy prunes the older record before its row is ever polled; its outcome was kept.
        state.records = [job(2)];
        assert.equal((yield* status(older.deploymentId)).state, "ready");
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });

    it.effect("doesn't give up on an upload that finishes just before the ten-minute mark", () => {
      const { state, test } = queueFixture();
      return Effect.gen(function* () {
        const { provider, input, status } = yield* setup(test);
        const earlier = yield* provider.deploy(input);
        state.records = [job(1)];
        assert.equal((yield* status(earlier.deploymentId)).state, "building");
        const hold = (route: string) => {
          let entered = () => {};
          let release = () => {};
          const reached = new Promise<void>((resolve) => (entered = resolve));
          state.hold = {
            route,
            entered,
            release: new Promise<void>((resolve) => (release = resolve)),
          };
          return { reached, release };
        };
        const upload = hold("/api/application.dropDeployment");
        const sending = yield* provider.deploy(input).pipe(Effect.forkScoped);
        yield* Effect.promise(() => upload.reached);
        yield* TestClock.adjust("599 seconds");
        const lookup = hold("/api/application.one");
        upload.release();
        yield* Effect.promise(() => lookup.reached);
        yield* TestClock.adjust("2 seconds");
        // Another row's poll matches records while the deploy is still looking up its URL.
        yield* status(earlier.deploymentId);
        lookup.release();
        const later = yield* Fiber.join(sending);
        const waiting = yield* status(later.deploymentId);
        assert.equal(waiting.state, "queued");
        assert.equal(waiting.message, undefined);
        state.records = [job(1), job(2)];
        assert.equal((yield* status(later.deploymentId)).state, "building");
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });

    it.effect("shows an upload the previous build already gave up on as an error", () => {
      const { test } = queueFixture();
      return Effect.gen(function* () {
        const { status } = yield* setup(test);
        // Stored by the build before waiting lists: no record, no outcome, no longer pending.
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(JSON.stringify([account.accountId, "deployment:legacy"])),
          ),
        );
        test.stored.set(
          Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
          JSON.stringify({
            origin: account.teamId,
            applicationId: "existing",
            previousIds: [],
            submittedAt: 0,
          }),
        );
        yield* TestClock.adjust("12 minutes");
        const legacy = yield* status("legacy");
        assert.equal(legacy.state, "error");
        assert.include(legacy.message ?? "", "within ten minutes");
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });

    it.effect("stops waiting after an hour and keeps the queue through a rejected upload", () => {
      const { state, test } = queueFixture();
      return Effect.gen(function* () {
        const { provider, input, status } = yield* setup(test);
        const dropped = yield* provider.deploy(input);
        yield* TestClock.adjust("10 minutes");
        state.upload = "reject";
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        state.upload = "ok";
        const next = yield* provider.deploy(input);
        yield* TestClock.adjust("50 minutes");
        // Dokploy never started the first upload; after an hour it stops holding a place in line.
        const given = yield* status(dropped.deploymentId);
        assert.equal(given.state, "error");
        assert.include(given.message ?? "", "after an hour");
        state.records = [job(1)];
        assert.equal((yield* status(next.deploymentId)).state, "building");
        assert.equal((yield* status(dropped.deploymentId)).state, "error");
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });

    it.effect("drops the lost-upload warning once the record appears and after pruning", () => {
      const { state, test } = queueFixture();
      return Effect.gen(function* () {
        const { provider, input, status } = yield* setup(test);
        state.upload = "lost";
        const lost = yield* provider.deploy(input);
        assert.include((yield* status(lost.deploymentId)).message ?? "", "confirmation was lost");
        state.records = [job(1, "cancelled")];
        const found = yield* status(lost.deploymentId);
        assert.equal(found.state, "canceled");
        assert.equal(found.message, undefined);
        state.records = [];
        const pruned = yield* status(lost.deploymentId);
        assert.equal(pruned.state, "canceled");
        assert.equal(pruned.message, undefined);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    });
  });

  it.effect(
    "recovers auto-create initialization/deletion, isolates preview, and keeps real domain URLs",
    () => {
      let collision = true;
      let projectCreated = false;
      let applications: { applicationId: string; name: string }[] = [];
      const createdNames: string[] = [];
      let failBuild = true;
      let uploadStatus = 400;
      let livePath = "/api";
      const test = fixture((request) => {
        switch (new URL(request.url).pathname) {
          case "/api/project.all":
            return json(
              collision
                ? [{ projectId: "other", name: "site", environments: [] }]
                : projectCreated
                  ? [
                      {
                        projectId: "owned",
                        name: "site",
                        environments: [
                          {
                            environmentId: "staging",
                            name: "staging",
                            isDefault: false,
                            applications: [],
                          },
                          {
                            environmentId: "production",
                            name: "production",
                            isDefault: true,
                            applications,
                          },
                        ],
                      },
                    ]
                  : [],
            );
          case "/api/project.create":
            projectCreated = true;
            return json({
              project: { projectId: "owned" },
              environment: { environmentId: "production" },
            });
          case "/api/application.create": {
            const data = body(request);
            if (
              !data ||
              typeof data !== "object" ||
              !("name" in data) ||
              typeof data.name !== "string"
            )
              throw new Error("Missing app name");
            assert.equal("environmentId" in data ? data.environmentId : undefined, "production");
            createdNames.push(data.name);
            const app = { applicationId: `app-${createdNames.length}`, name: data.name };
            applications.push(app);
            return json(app);
          }
          case "/api/application.saveBuildType":
            if (failBuild) {
              failBuild = false;
              return json({}, 400);
            }
            return json(true);
          case "/api/deployment.all":
            return json([]);
          case "/api/application.dropDeployment":
            return json(uploadStatus === 200 ? true : {}, uploadStatus);
          case "/api/application.one":
            return json({
              applicationId: "app",
              domains: [
                { host: "disabled.example.com", https: true, enabled: false },
                { host: "*.example.com", https: true },
                { host: "preview.example.com", https: true, domainType: "preview" },
                {
                  host: "site.example.com",
                  https: false,
                  path: livePath,
                  enabled: true,
                  domainType: "application",
                },
                {
                  host: "site.example.com",
                  https: false,
                  path: "/second",
                  enabled: true,
                  domainType: "application",
                },
              ],
            });
          default:
            throw new Error("Unexpected route");
        }
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(root, "bundle"));
        yield* fs.writeFileString(path.join(root, "bundle", "index.html"), "test");
        const provider = yield* createDokployDeployProvider({ storage: test.storage });
        yield* provider.link({ account, token });
        const input = {
          account,
          target: { kind: "docker-app" as const, id: "p0code:create" },
          source: {
            kind: "local-build" as const,
            projectRoot: root,
            directory: path.join(root, "bundle"),
            projectName: "site",
            projectId: ProjectId.make("original-project"),
          },
          environment: "preview" as const,
        };
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        assert.equal(createdNames.length, 0);
        collision = false;
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(createdNames, ["site-preview"]);
        assert.equal((yield* provider.deploy(input).pipe(Effect.result))._tag, "Failure");
        assert.equal(createdNames.length, 1);
        uploadStatus = 500;
        const uncertain = yield* provider.deploy(input);
        assert.equal(uncertain.url, "http://site.example.com/api");
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: uncertain.deploymentId }))
            .state,
          "queued",
        );
        livePath = "/changed";
        yield* TestClock.adjust("31 seconds");
        assert.equal(
          (yield* provider.deploymentStatus({ account, deploymentId: uncertain.deploymentId })).url,
          "http://site.example.com/changed",
        );
        assert.deepEqual(
          yield* provider.listDomains({
            account,
            target: input.target,
            projectId: input.source.projectId,
            environment: "production",
          }),
          [
            { name: "site.example.com", url: "http://site.example.com/changed" },
            { name: "site.example.com", url: "http://site.example.com/second" },
          ],
        );
        applications = [];
        uploadStatus = 200;
        yield* provider.deploy(input);
        yield* provider.deploy({ ...input, environment: "production" });
        assert.deepEqual(createdNames, ["site-preview", "site-preview", "site"]);
        yield* provider.unlink(account);
        assert.equal(test.stored.size, 0);
      }).pipe(Effect.scoped, Effect.provide(test.layer));
    },
  );

  it.effect(
    "honors dockerignore negations while never uploading secrets, dependencies or symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        for (const dir of [".git", "node_modules", "nested", "output", "case", ".aws"])
          yield* fs.makeDirectory(path.join(root, dir));
        for (const file of [
          "Dockerfile",
          ".env",
          ".env.example",
          ".git/config",
          "node_modules/library.js",
          "nested/.env.prod",
          "output/drop.txt",
          "output/keep.txt",
          "case/.ENV.prod",
          ".npmrc",
          ".aws/credentials",
          "private.pem",
        ])
          yield* fs.writeFileString(path.join(root, file), "private-or-build");
        yield* fs.symlink(path.join(root, ".env"), path.join(root, "innocent.txt"));
        yield* fs.symlink(path.join(root, ".git"), path.join(root, "innocent-directory"));
        yield* fs.writeFileString(
          path.join(root, ".dockerignore"),
          "output\n!output/keep.txt\n!**/.env*\n!.git/config\n!node_modules/library.js\n",
        );
        const archive = yield* packProject(root, root);
        assert.deepEqual(Object.keys(unzipSync(archive.bytes)).sort(), [
          ".dockerignore",
          "Dockerfile",
          "output/keep.txt",
        ]);
        const outside = yield* fs.makeTempDirectoryScoped();
        const denied = yield* packProject(outside, root).pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        if (denied._tag === "Failure") assert.include(denied.failure.message, "inside the project");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
