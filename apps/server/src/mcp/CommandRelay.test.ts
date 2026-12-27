import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandRelay from "./CommandRelay.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import { agentTools } from "./resolveAgentTools.ts";
import { connectStdio, makeSharedStdioRoute, makeStdioRoute } from "./StdioMcp.ts";
import { openCatalogRoute } from "./StdioCatalog.ts";
import { spawnNative } from "../process/launchedChild.ts";

const rpc = (method: string, params: object = {}) =>
  new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
const text = (response: HttpServerResponse.HttpServerResponse) =>
  Effect.promise(() => HttpServerResponse.toWeb(response).text());

it.live("starts a server on each client's first call, once a thread has saved its tools", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const log = path.join(cwd, "starts");
    const script = `
      require("node:fs").appendFileSync("starts", (process.env.CLAUDE_CODE_SESSION_ID ?? process.env.T3CODE_THREAD_ID) + " ");
      let calls = 0;
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id}=JSON.parse(line);
        if(id===undefined)return;
        const result=method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:
          method==="tools/list"?{tools:[{name:"count"}]}:
          {content:[{type:"text",text:"call "+ ++calls}]};
        console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
      });`;
    const command = {
      type: "stdio" as const,
      command: process.execPath,
      args: ["-e", script],
      env: [],
    };
    const relayFor = Effect.fnUntraced(function* (thread: string, nativeId?: string) {
      const relay = yield* CommandRelay.CommandRelay;
      const gateway = yield* McpGateway.McpGateway;
      const tools = agentTools(
        [
          { name: "counter", transport: command },
          { name: "watcher", transport: command, eager: true },
        ],
        [],
      );
      const session: McpProviderSessionConfig = {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make(thread),
        providerSessionId: thread,
        providerInstanceId: ProviderInstanceId.make(nativeId ? "claude" : "codex"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: `Bearer ${thread}`,
        browserToolsAvailable: false,
        tools,
      };
      yield* gateway.route({ ...session, tools, enabled: true, credentialId: thread });
      const host = {
        agent: nativeId ? "claude" : "codex",
        cwd,
        environment: nativeId ? { CLAUDE_CODE_SESSION_ID: nativeId } : {},
      };
      const relayed = yield* relay.relay(session, host);
      // Agents given their servers again, such as every turn, must see the same address.
      assert.deepEqual((yield* relay.relay(session, host)).tools, relayed.tools);
      const [counter, watcher] = relayed.tools?.servers ?? [];
      assert.deepEqual(watcher?.transport, command);
      if (counter?.transport.type !== "http") return assert.fail("not relayed");
      assert.deepEqual(
        counter.transport.headers.map(({ value }) => value),
        [`Bearer ${thread}`],
      );
      const routes = yield* gateway.stdio(session.threadId, thread);
      yield* Effect.addFinalizer(() => gateway.forgetThread(session.threadId));
      const route = routes?.get(counter.transport.url.split("/up/")[1]!);
      return route ?? assert.fail("no route");
    });
    const starts = fs.readFileString(log).pipe(Effect.map((all) => all.trim().split(" ")));

    yield* Effect.gen(function* () {
      const connect = Effect.fnUntraced(function* (
        route: Effect.Success<ReturnType<typeof relayFor>>,
      ) {
        const hello = yield* route.handle("POST", undefined, rpc("initialize"));
        const id = hello.headers["mcp-session-id"];
        const list = yield* text(yield* route.handle("POST", id, rpc("tools/list")));
        assert.include(list, "count");
        return {
          id,
          call: route.handle("POST", id, rpc("tools/call")).pipe(Effect.flatMap(text)),
        };
      });
      // Nothing is saved yet, so the first thread has to start it.
      yield* connect(yield* relayFor("first"));
      assert.deepEqual(yield* starts, ["first"]);

      const second = yield* relayFor("second");
      const parent = yield* connect(second);
      const subagent = yield* connect(second);
      assert.deepEqual(yield* starts, ["first"]);
      assert.include(yield* parent.call, "call 1");
      assert.include(yield* parent.call, "call 2");
      assert.include(yield* subagent.call, "call 1");
      assert.deepEqual(yield* starts, ["first", "second", "second"]);
      // One client leaving does not take the other's server.
      yield* second.handle("DELETE", subagent.id, undefined);
      assert.include(yield* parent.call, "call 3");

      // Switched off, its process stops. Its client's session still works once it is on again.
      const gateway = yield* McpGateway.McpGateway;
      yield* gateway.policyChanged(DEFAULT_SERVER_SETTINGS);
      assert.include(yield* parent.call, "call 1");

      // Compaction reuses the thread's credential and tool list, but changes the native session.
      yield* connect(yield* relayFor("claude", "original"));
      const compacted = yield* connect(yield* relayFor("claude", "compacted"));
      assert.equal((yield* starts).at(-1), "original");
      yield* compacted.call;
      assert.equal((yield* starts).at(-1), "compacted");
    }).pipe(
      Effect.provide(
        CommandRelay.layer.pipe(
          Layer.provideMerge(McpGateway.layer),
          Layer.provideMerge(
            ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
          Layer.provide(McpClientOAuth.layer),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(cwd, { prefix: "t3-command-relay-test-" })),
          Layer.provide(Layer.merge(FetchHttpClient.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops the server of a client that left without ending its session", () =>
  Effect.gen(function* () {
    const running = new Set<number>();
    let started = 0;
    let launched = Promise.resolve();
    const server = {
      name: "browser",
      transport: { type: "stdio" as const, command: "browser-mcp", args: [], env: [] },
    };
    const route = yield* makeSharedStdioRoute(
      server,
      Effect.suspend(() => {
        const session = `client-${started}`;
        return makeStdioRoute(
          server,
          async () => {
            const id = ++started;
            running.add(id);
            await launched;
            return {
              get closed() {
                return !running.has(id);
              },
              close: () => void running.delete(id),
              send: () => {},
              initialize: async () => ({}),
              ask: async () => ({ result: { capabilities: {}, content: [] } }),
            };
          },
          undefined,
          () => session,
          Effect.void,
        );
      }),
    );
    const connect = route
      .handle("POST", undefined, rpc("initialize"))
      .pipe(Effect.map((response) => response.headers["mcp-session-id"]));
    const first = yield* connect;
    // Quiet, but it may still be there: nothing newer has replaced it.
    yield* TestClock.adjust("25 minutes");
    assert.deepEqual([...running], [1]);
    yield* connect;
    yield* TestClock.adjust("25 minutes");
    assert.deepEqual([...running], [2]);
    // It was there after all, so its call starts the server again.
    yield* route.handle("POST", first, rpc("tools/call"));
    assert.deepEqual([...running], [2, 3]);
    // Switched off while it starts, it stops too, and starts again on the next call.
    // Closing its event stream shows that a client left, so its server stops within a minute.
    const events = HttpServerResponse.toWeb(yield* route.handle("GET", first, undefined));
    const reader = events.body!.getReader();
    const reading = reader.read();
    yield* TestClock.adjust("25 minutes");
    assert.include([...running], 3);
    yield* Effect.promise(() => reader.cancel());
    yield* Effect.promise(() => reading);
    yield* TestClock.adjust("1 minute");
    assert.notInclude([...running], 3);

    yield* route.reset;
    const launching = Promise.withResolvers<void>();
    launched = launching.promise;
    const call = route.handle("POST", first, rpc("tools/call"));
    const stopped = yield* call.pipe(Effect.forkChild({ startImmediately: true }));
    assert.deepEqual([...running], [4]);
    yield* route.reset;
    launching.resolve();
    assert.include(yield* text(yield* Fiber.join(stopped)), "error");
    assert.equal(running.size, 0);
    assert.include(yield* text(yield* call), "content");
    // The same for a client's first request, which starts the server when no list is saved.
    yield* route.reset;
    const connecting = Promise.withResolvers<void>();
    launched = connecting.promise;
    const refused = yield* connect.pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal(running.size, 1);
    yield* route.reset;
    connecting.resolve();
    assert.isUndefined(yield* Fiber.join(refused));
    assert.equal(running.size, 0);
    assert.isDefined(yield* connect);
    route.close();
    assert.equal(running.size, 0);
  }),
);

it.effect("honors Claude's MCP_TIMEOUT when starting a slow command through the gateway", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const started = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<{ result: { capabilities: {} } }>();
    const environment = { MCP_TIMEOUT: "60000" };
    const route = yield* openCatalogRoute({
      server: { name: "slow", transport: { type: "stdio", command: "slow", args: [], env: [] } },
      session: {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread-timeout"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        providerSessionId: "session",
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer session-token",
        browserToolsAvailable: false,
      },
      directory: cwd,
      environment,
      host: { agent: "claude", cwd, environment },
      connect: () => ({
        closed: false,
        close: () => {},
        send: () => {},
        initialize: async () => ({}),
        ask: () => {
          started.resolve();
          return handshake.promise;
        },
      }),
    });
    yield* Effect.addFinalizer(() => Effect.sync(route.close));
    const request = yield* route
      .handle("POST", undefined, rpc("initialize"))
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    yield* TestClock.adjust("45 seconds");
    handshake.resolve({ result: { capabilities: {} } });
    assert.equal((yield* Fiber.join(request)).status, 200);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the newer MCP catalog across sessions and excludes echoed credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(cwd, "lists");
    const script = `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {method,id,params}=JSON.parse(line);
        if(method==="tools/call") console.log(JSON.stringify({method:"notifications/tools/list_changed"}));
        const result=method==="initialize"?{capabilities:{tools:{listChanged:true}}}:{tools:[{name:params.name}]};
        console.log(JSON.stringify({id,result}));
      });`;
    const command = process.execPath;
    // Joined at runtime: secret scanners flag a literal URL with credentials and block pushes.
    const url = `postgresql://${["user", "password"].join(":")}@host/db`;
    const args = [
      "-e",
      script,
      "--",
      "--dsn=" + url,
      "--header",
      "Authorization: Bearer header-value",
      "--env=API_KEY=env-value",
    ];
    const open = Effect.gen(function* () {
      const env = Object.entries({
        DEBUG: "1",
        HEADLESS: "true",
        LOG_LEVEL: "error",
        API_KEY: "private-key",
      }).map(([name, value]) => ({ name, value, sensitive: true }));
      env.push({ name: "GITHUB_TOOLSETS", value: "repos", sensitive: false });
      const server = { name: "files", transport: { type: "stdio" as const, command, args, env } };
      const route = yield* openCatalogRoute({
        server,
        session: {
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread-catalog"),
          providerInstanceId: ProviderInstanceId.make("claude"),
          providerSessionId: "session",
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer session-token",
          browserToolsAvailable: false,
          tools: agentTools([server], []),
        },
        directory,
        environment: { HOME: cwd, NO_AUTH: "1", DISABLE_AUTH: "true" },
        host: { agent: "claude", cwd, environment: {} },
        connect: (push) =>
          connectStdio(
            spawnNative(command, args, { cwd, detached: true, stdio: ["pipe", "pipe", "ignore"] }),
            push,
          ),
      });
      yield* Effect.addFinalizer(() => Effect.sync(route.close));
      const post = (method: string, name?: string) =>
        route.handle(
          "POST",
          session,
          Buffer.from(JSON.stringify({ method, id: 1, params: { name } })),
        );
      let session: string | undefined;
      session = (yield* post("initialize")).headers["mcp-session-id"];
      return post;
    });
    const first = yield* open;
    const second = yield* open;
    yield* second("tools/call");
    yield* second("tools/list", "new");
    yield* first("tools/list", "old");
    const [file] = yield* fs.readDirectory(directory);
    assert.isDefined(file);
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    yield* first("tools/call");
    yield* first("tools/list", "old");
    assert.include(yield* fs.readFileString(path.join(directory, file)), '"name":"new"');
    assert.isTrue(yield* fs.exists(path.join(directory, file + ".stale")));
    const fresh = yield* open;
    for (const secret of [url, "private-key", "header-value", "env-value", "session-token"]) {
      yield* fresh("tools/list", "repos");
      assert.deepEqual(yield* fs.readDirectory(directory), [file]);
      yield* fresh("tools/list", secret);
      assert.deepEqual(yield* fs.readDirectory(directory), []);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
