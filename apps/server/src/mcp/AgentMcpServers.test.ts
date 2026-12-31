import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AccountProfileId,
  ProviderDriverKind,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers
      .list({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
          },
        },
      })
      .pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.effect(
  "reads OpenCode JSONC and alternate CLI homes without disclosing literal credentials",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(home, ".config", "opencode");
      yield* fs.makeDirectory(dir, { recursive: true });
      const file = path.join(dir, "opencode.jsonc");
      yield* fs.writeFileString(
        file,
        `{ // OpenCode
   "mcp":{
     "local":{"type":"local","command":["runner","--stdio"],"environment":{"API":"{env:API}","KEY":"private-value"},"enabled":false},
     "broken":{"type":"local","command":["cmd",1]},
     "remote":{"type":"remote","url":"https://example.com/mcp","headers":{"Authorization":"Bearer {env:KEY}","X-Key":"private-value"},"oauth":{"clientSecret":"private-value"}},
   }}`,
      );
      yield* fs.writeFileString(
        path.join(home, "config.toml"),
        '[mcp_servers.notes]\ncommand = "notes"',
      );
      yield* fs.writeFileString(
        path.join(dir, ".claude.json"),
        JSON.stringify({ mcpServers: { notes: { command: "notes" } } }),
      );
      const hidden = ProviderInstanceId.make("hidden");
      const profile = AccountProfileId.make("personal");
      yield* fs.writeFileString(
        path.join(dir, "config.toml"),
        '[mcp_servers.hidden]\ncommand = "hidden"',
      );
      const service = yield* AgentMcpServers.AgentMcpServers;
      const { servers } = yield* service
        .list({
          ...DEFAULT_SERVER_SETTINGS,
          activeAccountProfileId: profile,
          accountProfiles: [
            {
              id: profile,
              name: "Personal",
              excludedInstanceIds: [hidden],
              linkedEnvironmentIds: [],
              instanceOrder: [],
              autoSwitchOnLimit: false,
            },
          ],
          providerInstances: {
            [ProviderInstanceId.make("opencode")]: {
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
            },
            [hidden]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { homePath: dir },
            },
            [ProviderInstanceId.make("work")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { homePath: "~" },
            },
            [ProviderInstanceId.make("extra")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { homePath: dir },
            },
          },
        })
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, { OPENCODE_CONFIG: file }),
        );
      assert.lengthOf(servers, 3);
      assert.notInclude(JSON.stringify(servers), "private-value");
      const local = servers.find((s) => s.name === "local");
      assert.deepStrictEqual(local?.sources, [
        {
          agent: "OpenCode",
          driver: ProviderDriverKind.make("opencode"),
          file: "~/.config/opencode/opencode.jsonc",
          disabled: true,
        },
      ]);
      assert.deepStrictEqual(local?.transport, {
        type: "stdio",
        command: "runner",
        args: ["--stdio"],
        env: [
          { name: "API", value: "${API}", sensitive: false },
          { name: "KEY", value: "", sensitive: true },
        ],
      });
      const remote = servers.find((s) => s.name === "remote");
      assert.deepStrictEqual(remote?.dropped, ["oauth"]);
      assert.deepStrictEqual(remote?.valuesToEnter, ["X-Key header"]);
      assert.deepStrictEqual(remote?.transport, {
        type: "http",
        url: "https://example.com/mcp",
        headers: [
          { name: "Authorization", value: "Bearer ${KEY}", sensitive: false },
          { name: "X-Key", value: "", sensitive: true },
        ],
      });
      assert.deepStrictEqual(
        servers.find((s) => s.name === "notes")?.sources.map((s) => s.driver),
        ["codex", "claudeAgent"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect("only scans the effective homes of enabled accounts in the active profile", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const alternate = path.join(home, "work");
    const write = (name: string, text: string) =>
      Effect.gen(function* () {
        const file = path.join(home, name);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, text);
      });
    for (const prefix of ["default", "work"]) {
      const work = prefix === "work";
      yield* write(
        work ? "work/.claude.json" : ".claude.json",
        JSON.stringify({ mcpServers: { [prefix + "-claude"]: { command: "notes" } } }),
      );
      yield* write(
        work ? "work/config.toml" : ".codex/config.toml",
        `[mcp_servers.${prefix}-codex]\ncommand = "notes"`,
      );
      yield* write(
        work ? "work/opencode.json" : ".config/opencode/opencode.json",
        JSON.stringify({ mcp: { [prefix + "-oc"]: { type: "local", command: ["notes"] } } }),
      );
    }
    const service = yield* AgentMcpServers.AgentMcpServers;
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const oc = ProviderInstanceId.make("opencode");
    const profile = AccountProfileId.make("personal");
    const names = (
      providerInstances: typeof DEFAULT_SERVER_SETTINGS.providerInstances,
      excludedInstanceIds: ProviderInstanceId[] = [],
    ) =>
      service
        .list({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances,
          activeAccountProfileId: profile,
          accountProfiles: [
            {
              id: profile,
              name: "Personal",
              instanceOrder: [],
              excludedInstanceIds,
              linkedEnvironmentIds: [],
              autoSwitchOnLimit: false,
            },
          ],
        })
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.map(({ servers }) => servers.map((server) => server.name).sort()),
        );
    const openCode = { driver: ProviderDriverKind.make("opencode"), enabled: true };
    const workClaude = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: { homePath: "~/work" },
    };
    assert.deepStrictEqual(
      yield* names(
        {
          [codex]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [{ name: "CODEX_HOME", value: alternate, sensitive: true }],
          },
        },
        [claude],
      ),
      [],
    );
    assert.deepStrictEqual(yield* names({}), ["default-claude", "default-codex"]);
    assert.deepStrictEqual(yield* names({ [oc]: openCode }, [claude, codex, oc]), []);
    assert.deepStrictEqual(
      yield* names({
        [claude]: { ...workClaude, enabled: false },
        [codex]: { driver: ProviderDriverKind.make("codex"), enabled: false },
        [oc]: { ...openCode, enabled: false },
      }),
      [],
    );
    assert.deepStrictEqual(
      yield* names({ [ProviderInstanceId.make("other")]: workClaude }, [claude, codex]),
      ["work-claude"],
    );
    assert.deepStrictEqual(
      yield* names({
        [claude]: workClaude,
        [codex]: {
          driver: ProviderDriverKind.make("codex"),
          environment: [{ name: "CODEX_HOME", value: alternate, sensitive: false }],
        },
        [oc]: {
          ...openCode,
          environment: [{ name: "OPENCODE_CONFIG_DIR", value: alternate, sensitive: false }],
        },
      }),
      ["work-claude", "work-codex", "work-oc"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
