import {
  isEnvironmentAllowedInActiveProfile,
  isProviderAvailable,
  isProviderInstanceAllowedInActiveProfile,
  isProviderNativeSubagentThread,
  OrchestratorMcpFailure,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2ThreadShell,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isThreadInActiveAccountProfile,
  threadAccountProfile,
} from "@t3tools/shared/accountProfiles";
import { isBlockedForSubagents } from "@t3tools/shared/serverSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { isDirectFullAccessOutsideClient } from "../../McpInvocationContext.ts";
import { assertFullAccess, newCommandId, readCaller } from "../../threadAccess.ts";

const drivers = new Set(["claudeAgent", "codex", "antigravity"]);
type Target = Pick<
  OrchestrationV2ThreadShell,
  | "projectId"
  | "providerInstanceId"
  | "modelSelection"
  | "activeRunId"
  | "status"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "handoff"
  | "archivedAt"
  | "deletedAt"
>;

export function accountSelection(
  settings: ServerSettings,
  target: Target,
  accountId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  now: number,
) {
  const selection = target.modelSelection;
  if (
    !settings.agentAccountSwitchingEnabled ||
    (target.handoff !== undefined && target.handoff.state !== "failed") ||
    target.deletedAt !== null ||
    target.archivedAt !== null ||
    target.activeRunId !== null ||
    target.pendingRuntimeRequest !== null ||
    target.pendingBackgroundTasks?.length ||
    target.runningSubagentCount ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(target.status) ||
    selection.instanceId !== target.providerInstanceId ||
    selection.instanceId === accountId
  )
    return null;
  const source = providers.find((p) => p.instanceId === selection.instanceId);
  const destination = providers.find((p) => p.instanceId === accountId);
  if (
    !source ||
    !destination ||
    !drivers.has(source.driver) ||
    destination.driver !== source.driver
  )
    return null;
  for (const provider of [source, destination]) {
    if (
      settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels.includes(
        selection.model,
      ) ||
      isBlockedForSubagents(settings, provider.instanceId, selection.model) ||
      (settings.providerInstances[provider.instanceId]?.driver ?? provider.driver) !==
        provider.driver ||
      !resolveProjectProviderInstanceEnabled(settings, target.projectId, provider.instanceId) ||
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      !provider.models.some((m) => !m.isCustom && m.slug === selection.model) ||
      provider.models.some((m) => m.aliases?.includes(selection.model))
    )
      return null;
  }
  if (
    destination.status !== "ready" ||
    destination.auth.status !== "authenticated" ||
    destination.auth.credentialStatus === "expired" ||
    exhaustedUsageWindow(destination, now, selection.model)
  )
    return null;
  return { ...selection, instanceId: accountId };
}

const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Account switching requires a local full-access thread and Agent account switching in Labs, or a directly connected full-access MCP client with both account-switching Labs settings.",
  });
const refused = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Cannot switch this thread. Check visibility, idle state and exact model availability on the account.",
  });

export const switchAccount = Effect.fn("mcp.switchAccount")(function* ({
  threadId,
  accountId,
}: {
  threadId: ThreadId;
  accountId: ProviderInstanceId;
}) {
  const context = yield* readCaller();
  const { caller, scope, threads } = context;
  yield* assertFullAccess(context, denied().message);
  const outsideClient = isDirectFullAccessOutsideClient(scope);
  const localThread =
    caller !== undefined && scope.thread !== undefined && scope.client === undefined;
  if (!localThread && !outsideClient) return yield* denied();
  if (
    scope.thread?.subagent ||
    (caller !== undefined && (caller.linkOrigin || caller.id === threadId))
  ) {
    return yield* denied();
  }
  const settings = yield* (yield* ServerSettingsService).getSettings.pipe(Effect.mapError(denied));
  if (
    !settings.agentAccountSwitchingEnabled ||
    !isEnvironmentAllowedInActiveProfile(settings, scope.environmentId) ||
    (outsideClient && !settings.agentAccountSwitchingForOutsideClientsEnabled)
  )
    return yield* denied();
  const target = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(refused));
  if (!target || target.linkOrigin || isProviderNativeSubagentThread(target))
    return yield* refused();
  const folders = yield* ManagedProjectFolders;
  const profileThread = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    return {
      id: thread.id,
      projectId: thread.projectId,
      isScratchProject: yield* folders.isScratchProject(thread.projectId),
    };
  });
  const to = yield* profileThread(target);
  const from = caller === undefined ? to : yield* profileThread(caller);
  const projectId = caller === undefined ? target.projectId : caller.projectId;
  if (
    !isThreadInActiveAccountProfile(settings, from) ||
    !isThreadInActiveAccountProfile(settings, to) ||
    threadAccountProfile(settings, from)?.id !== threadAccountProfile(settings, to)?.id ||
    !isProviderInstanceAllowedInActiveProfile(
      settings,
      caller === undefined ? target.providerInstanceId : caller.providerInstanceId,
    ) ||
    !isProviderInstanceAllowedInActiveProfile(settings, accountId) ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, accountId) ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, target.providerInstanceId)
  )
    return yield* refused();
  const selection = accountSelection(
    settings,
    target,
    accountId,
    yield* (yield* ProviderRegistry).getProviders,
    yield* Clock.currentTimeMillis,
  );
  if (!selection) return yield* refused();
  yield* threads
    .dispatch({
      type: "provider.switch",
      commandId: yield* newCommandId(),
      threadId,
      modelSelection: selection,
      accountSwitchFrom: {
        selection: target.modelSelection,
        updatedAt: target.updatedAt,
        projectId: target.projectId,
        ...(outsideClient ? { outsideClient: true } : {}),
      },
    })
    .pipe(Effect.mapError(refused));
  return { threadId, accountId };
});
