import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName, ProviderInstanceId } from "@t3tools/contracts";

import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpGatewayEnabled: true,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});

it("invalidates a route after switching to another account", () => {
  const account = ProviderInstanceId.make("codex");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: true,
    mcpServers: {
      notes: { providerInstanceId: account, enabled: true, transport: routed.transport },
    },
  };
  assert.isTrue(
    gatewayStillAllows(settings, { projectId: null, providerInstanceId: account }, routed),
  );
  assert.isFalse(
    gatewayStillAllows(
      settings,
      { projectId: null, providerInstanceId: ProviderInstanceId.make("codex-work") },
      routed,
    ),
  );
  assert.isFalse(gatewayStillAllows(settings, { projectId: null }, routed));
});

it("rechecks command arguments, account and startup mode before first use", () => {
  const account = ProviderInstanceId.make("codex");
  const thread = { projectId: null, providerInstanceId: account };
  const command = {
    name: "files",
    transport: { type: "stdio" as const, command: "files-mcp", args: ["workspace"], env: [] },
  };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: true,
    mcpServers: {
      files: { providerInstanceId: account, enabled: true, transport: command.transport },
    },
  };
  assert.isTrue(gatewayStillAllows(settings, thread, command));
  assert.isFalse(
    gatewayStillAllows(
      settings,
      { ...thread, providerInstanceId: ProviderInstanceId.make("work") },
      command,
    ),
  );
  assert.isFalse(
    gatewayStillAllows(
      settings,
      { ...thread, toolOverrides: { mcpServers: { files: false } } },
      command,
    ),
  );
  assert.isFalse(
    gatewayStillAllows(settings, thread, {
      ...command,
      transport: { ...command.transport, args: ["other"] },
    }),
  );
  assert.isFalse(
    gatewayStillAllows(
      {
        ...settings,
        mcpServers: { files: { enabled: true, transport: { ...command.transport, eager: true } } },
      },
      thread,
      command,
    ),
  );
});
