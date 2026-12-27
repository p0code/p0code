import type { ExecutionEnvironmentPlatformOs, RuntimeMode } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { resolveProviderSandbox, type SandboxState } from "./environmentSandbox.logic";

it.each<[string, ExecutionEnvironmentPlatformOs, RuntimeMode, SandboxState]>([
  ["codex", "darwin", "approval-required", "read-only"],
  ["codex", "linux", "auto", "workspace-write"],
  ["codex", "linux", "full-access", "off"],
  ["cursor", "linux", "auto", "provider-sandbox"],
  ["cursor", "linux", "full-access", "off"],
  ["cursor", "windows", "auto", "platform-unsupported"],
  ["cursor", "windows", "auto-accept-edits", "cannot-start"],
  ["muse", "darwin", "full-access", "off"],
  ["claudeAgent", "darwin", "approval-required", "provider-settings"],
  ["opencode", "linux", "approval-required", "none"],
  ["someFutureDriver", "linux", "approval-required", "unmanaged"],
])("%s on %s in %s is %s", (driver, os, defaultMode, state) => {
  expect(
    resolveProviderSandbox({ driver, os, defaultMode, supportedRuntimeModes: undefined }).state,
  ).toBe(state);
});

it("reports the mode a provider falls back to", () => {
  expect(
    resolveProviderSandbox({
      driver: "muse",
      os: "linux",
      defaultMode: "auto-accept-edits",
      supportedRuntimeModes: ["approval-required", "auto", "full-access"],
    }),
  ).toEqual({ mode: "approval-required", state: "provider-sandbox" });
});
