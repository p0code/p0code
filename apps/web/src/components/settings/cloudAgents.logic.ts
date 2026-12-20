import {
  PROVIDER_DISPLAY_NAMES,
  isCloudAgentSupportedDriver,
  type CloudAgentOrigin,
  type CloudAgentSummary,
  type ServerProvider,
} from "@t3tools/contracts";

export function providerDisplayName(provider: ServerProvider): string {
  return provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
}

export function isCloudAgentSupported(provider: ServerProvider): boolean {
  return isCloudAgentSupportedDriver(provider.driver);
}

/** "Cursor (work) · a@example.com" — the account a cloud agent is locked to. */
export function cloudAgentOriginLabel(origin: CloudAgentOrigin): string {
  const provider =
    origin.instanceDisplayName ?? PROVIDER_DISPLAY_NAMES[origin.driver] ?? origin.driver;
  return `${provider} · ${origin.accountLabel}`;
}

const ACTIVE_RUN_STATUSES = new Set(["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK"]);

/** The status word worth showing: a run's when one is known, else the agent's. */
export function cloudAgentStatus(agent: Pick<CloudAgentSummary, "status" | "runStatus">): string {
  return agent.runStatus ?? agent.status;
}

export function cloudAgentIsRunning(
  agent: Pick<CloudAgentSummary, "status" | "runStatus">,
): boolean {
  return ACTIVE_RUN_STATUSES.has(cloudAgentStatus(agent).toUpperCase());
}
