import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Drivers with a real provider-hosted cloud-agent integration. A driver is
 * listed only when its package implements the matching provider API; the
 * server still refuses instances without that capability.
 */
const CLOUD_AGENT_SUPPORTED_DRIVERS = ["cursor"] as const;
export type CloudAgentSupportedDriver = (typeof CLOUD_AGENT_SUPPORTED_DRIVERS)[number];

export const isCloudAgentSupportedDriver = (driver: ProviderDriverKind): boolean =>
  (CLOUD_AGENT_SUPPORTED_DRIVERS as ReadonlyArray<string>).includes(driver);

export const CloudAgentId = TrimmedNonEmptyString.check(Schema.isMaxLength(256)).pipe(
  Schema.brand("CloudAgentId"),
);
export type CloudAgentId = typeof CloudAgentId.Type;

export const CloudAgentRunId = TrimmedNonEmptyString.check(Schema.isMaxLength(256)).pipe(
  Schema.brand("CloudAgentRunId"),
);
export type CloudAgentRunId = typeof CloudAgentRunId.Type;

export const CloudAgentMode = Schema.Literals(["agent", "plan"]);
export type CloudAgentMode = typeof CloudAgentMode.Type;

/**
 * The provider instance and account a cloud agent was launched under. The
 * server stamps this at launch and re-checks it on every later operation, so
 * changing which account an instance signs in with never re-homes an agent.
 * `accountKey` is a stable fingerprint of the account, never a credential.
 */
export const CloudAgentOrigin = Schema.Struct({
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  instanceDisplayName: Schema.optional(TrimmedNonEmptyString),
  accountKey: TrimmedNonEmptyString,
  accountLabel: TrimmedNonEmptyString,
});
export type CloudAgentOrigin = typeof CloudAgentOrigin.Type;

export const CloudAgentSummary = Schema.Struct({
  id: CloudAgentId,
  name: Schema.optional(TrimmedNonEmptyString),
  /** The provider's own agent status word, e.g. `ACTIVE`, `IDLE`, `ARCHIVED`. */
  status: TrimmedNonEmptyString,
  latestRunId: Schema.optional(CloudAgentRunId),
  /** The provider's own latest-run status word, e.g. `RUNNING`, `FINISHED`. */
  runStatus: Schema.optional(TrimmedNonEmptyString),
  url: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
  createdAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  origin: CloudAgentOrigin,
});
export type CloudAgentSummary = typeof CloudAgentSummary.Type;

export const CloudAgentBranch = Schema.Struct({
  repoUrl: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  prUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
});
export type CloudAgentBranch = typeof CloudAgentBranch.Type;

export const CloudAgentRepository = Schema.Struct({
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  startingRef: Schema.optional(TrimmedNonEmptyString),
});
export type CloudAgentRepository = typeof CloudAgentRepository.Type;

export const CloudAgentDetail = Schema.Struct({
  ...CloudAgentSummary.fields,
  result: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Number),
  branches: Schema.optionalKey(Schema.Array(CloudAgentBranch)),
  repositories: Schema.optionalKey(Schema.Array(CloudAgentRepository)),
  autoCreatePR: Schema.optionalKey(Schema.Boolean),
});
export type CloudAgentDetail = typeof CloudAgentDetail.Type;

export const CloudAgentAccountInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type CloudAgentAccountInput = typeof CloudAgentAccountInput.Type;

export const CloudAgentAccountResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  instanceDisplayName: Schema.optional(TrimmedNonEmptyString),
  supported: Schema.Boolean,
  accountKey: Schema.optional(TrimmedNonEmptyString),
  accountLabel: Schema.optional(TrimmedNonEmptyString),
});
export type CloudAgentAccountResult = typeof CloudAgentAccountResult.Type;

export const CloudAgentListInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
});
export type CloudAgentListInput = typeof CloudAgentListInput.Type;

export const CloudAgentListResult = Schema.Struct({
  origin: CloudAgentOrigin,
  agents: Schema.Array(CloudAgentSummary),
  nextCursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
});
export type CloudAgentListResult = typeof CloudAgentListResult.Type;

export const CloudAgentLaunchInput = Schema.Struct({
  accountKey: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(100_000)),
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  modelId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  mode: Schema.optionalKey(CloudAgentMode),
  autoCreatePR: Schema.optionalKey(Schema.Boolean),
  workOnCurrentBranch: Schema.optionalKey(Schema.Boolean),
  repositories: Schema.optionalKey(Schema.Array(CloudAgentRepository)),
});
export type CloudAgentLaunchInput = typeof CloudAgentLaunchInput.Type;

export const CloudAgentGetInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  agentId: CloudAgentId,
});
export type CloudAgentGetInput = typeof CloudAgentGetInput.Type;

export const CloudAgentFollowUpInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  agentId: CloudAgentId,
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(100_000)),
  mode: Schema.optionalKey(CloudAgentMode),
});
export type CloudAgentFollowUpInput = typeof CloudAgentFollowUpInput.Type;

export const CloudAgentFollowUpResult = Schema.Struct({
  agent: CloudAgentSummary,
  runId: Schema.optional(CloudAgentRunId),
  runStatus: Schema.optional(TrimmedNonEmptyString),
});
export type CloudAgentFollowUpResult = typeof CloudAgentFollowUpResult.Type;

export const CloudAgentErrorReason = Schema.Literals([
  "unsupported-provider",
  "instance-not-found",
  "account-mismatch",
  "not-registered",
  "not-found",
  "unauthenticated",
  "provider-error",
]);
export type CloudAgentErrorReason = typeof CloudAgentErrorReason.Type;

export class CloudAgentOperationError extends Schema.TaggedError<CloudAgentOperationError>()(
  "CloudAgentOperationError",
  {
    operation: Schema.String,
    reason: CloudAgentErrorReason,
    detail: TrimmedNonEmptyString,
    instanceId: Schema.optional(ProviderInstanceId),
    agentId: Schema.optional(CloudAgentId),
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cloud agent ${this.operation} failed: ${this.detail}`;
  }
}
