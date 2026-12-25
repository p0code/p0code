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
