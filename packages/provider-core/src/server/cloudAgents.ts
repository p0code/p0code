import type {
  CloudAgentBranch,
  CloudAgentId,
  CloudAgentMode,
  CloudAgentOperationError,
  CloudAgentRepository,
  CloudAgentRunId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/** The account behind an instance's current credential, as a fingerprint plus a display label. */
export interface ProviderCloudAgentAccount {
  /** Stable fingerprint of the account. Never a credential, never sent to the provider. */
  readonly accountKey: string;
  /** Human-readable account name for the UI, e.g. an email address. */
  readonly accountLabel: string;
}

/** A cloud agent as its provider reports it, before the server stamps its origin. */
export interface ProviderCloudAgentSummary {
  readonly id: CloudAgentId;
  readonly name?: string | undefined;
  readonly status: string;
  readonly latestRunId?: CloudAgentRunId | undefined;
  readonly runStatus?: string | undefined;
  readonly url?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface ProviderCloudAgentDetail extends ProviderCloudAgentSummary {
  readonly result?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly branches?: ReadonlyArray<CloudAgentBranch> | undefined;
  readonly repositories?: ReadonlyArray<CloudAgentRepository> | undefined;
  readonly autoCreatePR?: boolean | undefined;
}

export interface ProviderCloudAgentLaunchInput {
  readonly prompt: string;
  readonly name?: string | undefined;
  readonly modelId?: string | undefined;
  readonly mode?: CloudAgentMode | undefined;
  readonly autoCreatePR?: boolean | undefined;
  readonly workOnCurrentBranch?: boolean | undefined;
  readonly repositories?: ReadonlyArray<CloudAgentRepository> | undefined;
}

export interface ProviderCloudAgentListInput {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export interface ProviderCloudAgentListResult {
  readonly agents: ReadonlyArray<ProviderCloudAgentSummary>;
  readonly nextCursor?: string | undefined;
}

export interface ProviderCloudAgentFollowUpInput {
  readonly agentId: CloudAgentId;
  readonly prompt: string;
  readonly mode?: CloudAgentMode | undefined;
}

export interface ProviderCloudAgentFollowUpResult {
  readonly runId?: CloudAgentRunId | undefined;
  readonly runStatus?: string | undefined;
}

/**
 * One RPC gets one account-bound client. Resolve the credential once for both
 * account verification and subsequent provider requests, never across RPCs.
 */
export interface ProviderCloudAgents {
  readonly resolveAccount: () => Effect.Effect<ProviderCloudAgentAccount, CloudAgentOperationError>;
  readonly launch: (
    input: ProviderCloudAgentLaunchInput,
  ) => Effect.Effect<ProviderCloudAgentSummary, CloudAgentOperationError>;
  readonly list: (
    input: ProviderCloudAgentListInput,
  ) => Effect.Effect<ProviderCloudAgentListResult, CloudAgentOperationError>;
  readonly get: (
    agentId: CloudAgentId,
  ) => Effect.Effect<ProviderCloudAgentDetail, CloudAgentOperationError>;
  readonly followUp: (
    input: ProviderCloudAgentFollowUpInput,
  ) => Effect.Effect<ProviderCloudAgentFollowUpResult, CloudAgentOperationError>;
}
