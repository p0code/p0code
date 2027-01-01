/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to T3's list. Read-only: T3 never writes a provider's config.
 */
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import * as McpServerIcons from "./McpServerIcons.ts";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Written values stay behind for the user to enter again; a plain reference or "" comes along. */
function variables(record: unknown, valuesToEnter: Array<string>, label = (name: string) => name) {
  if (!isRecord(record)) return [];
  return Object.entries(record).flatMap(([name, value]) => {
    if (typeof value !== "string") return [];
    if (value === "" || REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor (Grok Build), GitHub Copilot, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  const disabled = entry.disabled === true || entry.enabled === false;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  // Claude's WebSocket servers aren't HTTP ones, and T3 has no transport for them.
  if (entry.type === "ws") return undefined;
  const headers = variables(entry.headers, valuesToEnter, (header) => `${header} header`);
  return found(name, { type: "http", url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers) : [];
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

/** Translate only simple OpenCode references. Never resolve secrets from the environment or files. */
function parseOpenCode(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file) || !isRecord(file.mcp)) return [];
  return Object.entries(file.mcp).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const local = entry.type === "local";
    if (!local && entry.type !== "remote") return [];
    const known = local ? ["command", "environment"] : ["url", "headers"];
    const dropped = Object.keys(entry).filter(
      (key) => !["enabled", "type", ...known].includes(key),
    );
    const valuesToEnter: string[] = [];
    const common = { disabled: entry.enabled === false, dropped, valuesToEnter };
    const vars = local ? entry.environment : entry.headers;
    const normalized = isRecord(vars)
      ? Object.fromEntries(
          Object.entries(vars).map(([key, value]) => [
            key,
            typeof value === "string"
              ? value.replace(
                  /^(Bearer |Basic |Token )?\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/,
                  "$1${$2}",
                )
              : value,
          ]),
        )
      : undefined;
    const safe = variables(normalized, valuesToEnter, (key) => (local ? key : key + " header"));
    if (local) {
      if (!Array.isArray(entry.command) || !entry.command.every((arg) => typeof arg === "string"))
        return [];
      const [command, ...args] = entry.command;
      return found(name, { type: "stdio", command, args, env: safe }, common) ?? [];
    }
    return found(name, { type: "http", url: entry.url, headers: safe }, common) ?? [];
  });
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
      // Codex also takes `{ name, source }`; T3 starts the server on its own host either way.
      const variable =
        typeof item === "string" ? item : isRecord(item) ? stringOf(item.name) : undefined;
      return variable === undefined ? [] : [{ name: variable, value: `\${${variable}:-}` }];
    });
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    const bearer = stringOf(entry.bearer_token_env_var);
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, (header) => `${header} header`),
        ...(bearer === undefined ? [] : [{ name: "Authorization", value: `Bearer \${${bearer}}` }]),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) =>
              typeof variable === "string" ? [{ name: header, value: `\${${variable}:-}` }] : [],
            )
          : []),
      ],
      (header) => header.toLowerCase(),
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

const configFiles = Effect.fn("AgentMcpServers.configFiles")(function* (settings: ServerSettings) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const files: ConfigFile[] = [];
  // Accounts replace their implicit defaults by ID. Only an enabled account may add a path.
  const ids = new Set(["claudeAgent", "codex", ...Object.keys(settings.providerInstances)]);
  for (const id of ids) {
    const instanceId = ProviderInstanceId.make(id);
    if (!resolveProjectProviderInstanceEnabled(settings, null, instanceId)) continue;
    const instance = settings.providerInstances[instanceId];
    const driver = instance?.driver ?? ProviderDriverKind.make(id);
    const overrides = new Map(instance?.environment?.map((entry) => [entry.name, entry]));
    // A private override must not silently fall back to another account's default file.
    let privatePath = false;
    const variable = (name: string) => {
      const override = overrides.get(name);
      if (!override) return env[name]?.trim();
      if (override.sensitive || override.valueRedacted || typeof override.value !== "string") {
        privatePath = true;
        return undefined;
      }
      return override.value.trim();
    };
    const dir = (name: string, fallback: string) =>
      expandHomePath(variable(name) || path.join(home, fallback), home);
    const add = (agent: string, file: string, parse: ConfigFile["parse"] = parseMcpServersJson) => {
      if (!privatePath) files.push({ agent, driver, path: file, parse });
    };
    if (driver === "opencode") {
      const root =
        variable("OPENCODE_CONFIG_DIR") || path.join(dir("XDG_CONFIG_HOME", ".config"), "opencode");
      for (const file of ["config.json", "opencode.json", "opencode.jsonc"]) {
        add("OpenCode", path.join(root, file), parseOpenCode);
      }
      const custom = variable("OPENCODE_CONFIG");
      if (custom) add("OpenCode", custom, parseOpenCode);
    } else if (driver === "claudeAgent" || driver === "codex") {
      const configured = isRecord(instance?.config)
        ? stringOf(instance.config.homePath)?.trim()
        : undefined;
      const claude = driver === "claudeAgent";
      const root = configured
        ? expandHomePath(configured, home)
        : claude
          ? dir("CLAUDE_CONFIG_DIR", "")
          : dir("CODEX_HOME", ".codex");
      if (claude) add("Claude", path.join(root, ".claude.json"), parseClaudeJson);
      else add("Codex", path.join(root, "config.toml"), parseCodexToml);
    } else if (driver === "cursor") {
      add("Grok Build", path.join(dir("CURSOR_CONFIG_DIR", ".cursor"), "mcp.json"));
    } else if (driver === "githubCopilot") {
      add("GitHub Copilot", path.join(dir("COPILOT_HOME", ".copilot"), "mcp-config.json"));
    } else if (driver === "kiro") {
      add("Kiro", path.join(home, ".kiro", "settings", "mcp.json"));
    } else if (driver === "antigravity") {
      add("Antigravity", path.join(home, ".gemini", "antigravity", "mcp_config.json"));
    } else if (driver === "fx") {
      add("fx", path.join(dir("FX_HOME", ".fx"), "mcp.json"));
    }
  }
  return [
    ...new Map(files.map((file) => [file.driver + "\n" + path.resolve(file.path), file])).values(),
  ];
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: (
      settings: ServerSettings,
    ) => Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
  }
>()("p0/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const list = Effect.fn("AgentMcpServers.list")(function* (settings: ServerSettings) {
    return yield* listFrom(fs, settings, icons).pipe(Effect.provideService(Path.Path, path));
  });
  return AgentMcpServers.of({ list });
});

export const layer = Layer.effect(AgentMcpServers, make);

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (
  fs: FileSystem.FileSystem,
  settings: ServerSettings,
  icons: Option.Option<McpServerIcons.McpServerIcons["Service"]>,
) {
  const home = yield* HostProcess.HomeDirectory;
  const tilde = (file: string) => {
    const relative = workspaceRelativeFilePath(file, home);
    if (relative === null) return file;
    return relative === "." ? "~" : `~/${relative}`;
  };
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  for (const config of yield* configFiles(settings)) {
    // An explicit config override may point at a device or a pipe.
    const info = yield* fs.stat(config.path).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    const text = yield* fs.readFileString(config.path).pipe(Effect.option);
    if (Option.isNone(text)) continue;
    // A file the agent itself couldn't read either names nothing worth offering.
    const servers = yield* Effect.try({
      try: () => config.parse(text.value),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const { project, disabled, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
      } else {
        existing.sources.push(source);
        // Every file's settings T3 leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  if (Option.isNone(icons)) return { servers };
  return {
    servers: yield* Effect.forEach(
      servers,
      (server) =>
        server.transport?.type !== "http"
          ? Effect.succeed(server)
          : icons.value
              .iconFor(server.transport.url)
              .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon }))),
      { concurrency: 4 },
    ),
  };
});
