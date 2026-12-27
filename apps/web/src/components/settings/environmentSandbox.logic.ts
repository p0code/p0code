import type { ExecutionEnvironmentPlatformOs, RuntimeMode } from "@t3tools/contracts";

import { resolveCompatibleRuntimeMode } from "../chat/runtimeModeConfig";

/**
 * What p0code asks a provider to do, never proof that the operating system enforced it:
 * servers do not report whether a sandbox started.
 */
export type SandboxState =
  | "read-only"
  | "workspace-write"
  | "provider-sandbox"
  | "off"
  | "provider-settings"
  | "none"
  | "unmanaged"
  | "platform-unsupported"
  | "cannot-start";

export interface ProviderSandbox {
  /** The mode the provider runs in, which differs from the default when it lacks that mode. */
  readonly mode: RuntimeMode;
  readonly state: SandboxState;
}

/** Mirrors the server's provider adapters; keep in step when one changes its sandbox options. */
export function resolveProviderSandbox(input: {
  readonly driver: string;
  readonly os: ExecutionEnvironmentPlatformOs;
  readonly defaultMode: RuntimeMode;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}): ProviderSandbox {
  const { mode } = resolveCompatibleRuntimeMode(input.defaultMode, input.supportedRuntimeModes);
  return { mode, state: sandboxState(input.driver, input.os, mode) };
}

function sandboxState(
  driver: string,
  os: ExecutionEnvironmentPlatformOs,
  mode: RuntimeMode,
): SandboxState {
  switch (driver) {
    case "codex":
      if (mode === "full-access") return "off";
      return mode === "approval-required" ? "read-only" : "workspace-write";
    case "cursor":
      if (mode === "full-access") return "off";
      if (os !== "windows") return "provider-sandbox";
      return mode === "auto-accept-edits" ? "cannot-start" : "platform-unsupported";
    case "muse":
      return mode === "full-access" ? "off" : "provider-sandbox";
    case "claudeAgent":
    case "githubCopilot":
      return "provider-settings";
    case "opencode":
    case "pi":
      return "none";
    default:
      return "unmanaged";
  }
}
