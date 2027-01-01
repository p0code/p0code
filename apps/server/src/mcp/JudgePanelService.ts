// @effect-diagnostics nodeBuiltinImport:off - roles are read synchronously by tool listing
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { OrchestratorMcpConveneJudgesInput as PanelInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  DEFAULT_SERVER_SETTINGS,
  type JudgeMember,
  type OrchestratorMcpConveneJudgesInput,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { clampRuntimeMode, runtimeModeRank } from "./delegatedTaskModes.ts";
import { isBlockedForSubagents } from "@t3tools/shared/serverSettings";
import {
  autoSwitchesAccountOnLimit,
  limitFailoverSelection,
} from "@t3tools/shared/accountProfiles";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

interface Coordinator {
  /** The panel the main agent asked for. The coordinator launches this, whatever it passes. */
  readonly request: OrchestratorMcpConveneJudgesInput;
  readonly expanded: boolean;
}
const coordinators = new Map<string, Coordinator>();
const reviewers = new Set<string>();
/** Coordinators whose launch is in flight. Not saved, so a restart mid-launch can try again. */
const launching = new Set<string>();
const encodeRoles = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
let rolesFile: string | undefined;
// Roles are read synchronously while listing tools, so they live in memory and are mirrored to disk.
const saveRoles = () => {
  if (rolesFile === undefined) return;
  try {
    // Replaced in one step, so a crash mid-write cannot lose the saved roles.
    NodeFS.writeFileSync(
      `${rolesFile}.tmp`,
      encodeRoles({ coordinators: [...coordinators], reviewers: [...reviewers] }),
    );
    NodeFS.renameSync(`${rolesFile}.tmp`, rolesFile);
  } catch {
    // A panel still works until the next restart.
  }
};
/** Reloads the roles saved in `file`, so a restart does not strand a running panel. */
export const persistJudgeRoles = (file: string) => {
  rolesFile = file;
  coordinators.clear();
  reviewers.clear();
  launching.clear();
  try {
    const saved = decodeRoles(NodeFS.readFileSync(file, "utf8"));
    for (const [key, coordinator] of saved.coordinators) coordinators.set(key, coordinator);
    for (const key of saved.reviewers) reviewers.add(key);
  } catch {
    // Nothing saved yet, or unreadable.
  }
};
const coordinatorKey = (scope: McpInvocationScope, threadId: string) =>
  `${scope.environmentId}:${threadId}`;
export const markReviewThread = (scope: McpInvocationScope, threadId: string) => {
  reviewers.add(coordinatorKey(scope, threadId));
  saveRoles();
};
export const isJudgeReviewer = (scope: McpInvocationScope) =>
  scope.thread !== undefined && reviewers.has(coordinatorKey(scope, scope.thread.threadId));

/** A coordinator thread whose one convene_judges launch is still ahead of it. */
export const isLaunchingJudgeCoordinator = (threadId: string) =>
  [...coordinators].some(
    ([key, coordinator]) => key.endsWith(`:${threadId}`) && !coordinator.expanded,
  );

export const judgeToolEnabled = () => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && !isJudgeReviewer(scope));
};

/**
 * Auto means "review without prompting". Below Auto, providers ask before shell reads such as
 * `git diff`, so a provider without Auto takes the narrowest mode above it instead.
 * The caller's mode still caps the result.
 */
export function judgeRuntimeMode(
  setting: RuntimeMode,
  callerMode: RuntimeMode,
  supported: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  const wanted =
    setting === "auto" && supported !== undefined && supported.length > 0
      ? (supported
          .filter((mode) => runtimeModeRank(mode) >= runtimeModeRank("auto"))
          .toSorted((left, right) => runtimeModeRank(left) - runtimeModeRank(right))[0] ?? setting)
      : setting;
  return clampRuntimeMode(wanted, callerMode, supported);
}

const encodePanelRequest = Schema.encodeSync(Schema.fromJsonString(PanelInput));
const decodeRoles = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      coordinators: Schema.Array(
        Schema.Tuple([
          Schema.String,
          Schema.Struct({ request: PanelInput, expanded: Schema.Boolean }),
        ]),
      ),
      reviewers: Schema.Array(Schema.String),
    }),
  ),
);

/** A judge picked by name keeps the instance and options the owner configured for it. */
const withConfigured = (member: JudgeMember, configured: ReadonlyArray<JudgeMember>) => {
  const matches = (judge: JudgeMember) =>
    judge.model === member.model &&
    (member.providerInstanceId
      ? judge.providerInstanceId === member.providerInstanceId
      : !member.driverKind || judge.driverKind === member.driverKind);
  const match =
    configured.find((judge) => judge.enabled && matches(judge)) ?? configured.find(matches);
  const providerInstanceId = member.providerInstanceId ?? match?.providerInstanceId;
  const driverKind = member.driverKind ?? match?.driverKind;
  const options = member.options ?? match?.options;
  return {
    ...member,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    ...(driverKind ? { driverKind } : {}),
    ...(options ? { options } : {}),
  };
};

function quotaReset(provider: ServerProvider, model: string, now: number) {
  if (provider.usageLimits?.unavailable || provider.usageLimits?.needsUsageAccess) return;
  const reset = exhaustedUsageWindow(provider, now, model)?.resetsAt;
  return reset && Date.parse(reset) > now ? reset : undefined;
}

export function resolveJudges(
  members: ReadonlyArray<JudgeMember>,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  settings: ServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return members
    .filter((member) => member.enabled)
    .map((member) => {
      const candidates = providers.filter(
        (provider) =>
          provider.enabled &&
          (member.providerInstanceId
            ? provider.instanceId === member.providerInstanceId
            : provider.driver === member.driverKind &&
              !isBlockedForSubagents(settings, provider.instanceId)),
      );
      const provider =
        (!member.providerInstanceId && member.driverKind === "opencode"
          ? candidates.find(
              (p) =>
                p.installed &&
                p.status !== "error" &&
                p.auth.status !== "unauthenticated" &&
                p.models.some((m) => m.slug === member.model) &&
                !isBlockedForSubagents(settings, p.instanceId, member.model, p.driver) &&
                !quotaReset(p, member.model, now),
            )
          : undefined) ?? candidates[0];
      const blocked =
        provider !== undefined &&
        isBlockedForSubagents(settings, provider.instanceId, member.model, provider.driver);
      const reset = provider && quotaReset(provider, member.model, now);
      // Keep the original target when the recovery worker can switch accounts.
      // It applies the project's restrictions and rechecks policy before switching.
      const canRecover =
        provider &&
        reset &&
        autoSwitchesAccountOnLimit(settings) &&
        limitFailoverSelection({
          settings,
          providers,
          projectId: null,
          now,
          selection: { instanceId: provider.instanceId, model: member.model },
        }) !== null;
      const exhausted = reset !== undefined && !canRecover;
      return {
        member,
        unavailableReason: blocked
          ? "blocked in Settings"
          : !provider
            ? "provider unavailable"
            : !provider.installed
              ? "provider not installed"
              : provider.auth.status === "unauthenticated"
                ? "provider unauthenticated"
                : provider.status === "error"
                  ? "provider error"
                  : exhausted
                    ? `usage limit until ${reset}`
                    : "model missing",
        target:
          !blocked &&
          !exhausted &&
          provider?.installed &&
          provider.status !== "error" &&
          provider.auth.status !== "unauthenticated" &&
          provider.models.some((model) => model.slug === member.model)
            ? {
                providerInstanceId: provider.instanceId,
                model: member.model,
                ...(member.options ? { options: member.options } : {}),
              }
            : undefined,
      };
    });
}

/** The coordinator owns the reviewer completion cohort and returns one report to the main agent. */
export function makeJudgePanel(deps: {
  settings: Effect.Effect<ServerSettings, OrchestratorMcpFailure>;
  providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
  /** The calling thread's runtime mode; a child it starts can never run broader. */
  callerRuntimeMode: Effect.Effect<RuntimeMode, OrchestratorMcpFailure>;
  delegate: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
}) {
  return {
    convene: Effect.fn("JudgePanelService.convene")(function* (
      scope: McpInvocationScope,
      input: OrchestratorMcpConveneJudgesInput,
    ) {
      const key = scope.thread ? coordinatorKey(scope, scope.thread.threadId) : undefined;
      const own = key === undefined ? undefined : coordinators.get(key);
      if (
        isJudgeReviewer(scope) ||
        (input.asCoordinator && (own === undefined || own.expanded)) ||
        (!input.asCoordinator && own !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Only this panel's coordinator may launch its judges; reviewers cannot create panels.",
        });
      const panel = input.asCoordinator && own ? own.request : input;
      const settings = yield* deps.settings;
      const providers = yield* deps.providers;
      const callerRuntimeMode = yield* deps.callerRuntimeMode;
      const runtimeModeOn = (providerInstanceId: string | undefined) =>
        judgeRuntimeMode(
          settings.judgeRuntimeMode,
          callerRuntimeMode,
          providers.find((provider) => provider.instanceId === providerInstanceId)
            ?.supportedRuntimeModes,
        );
      const resolved = resolveJudges(
        panel.members?.map((member) => withConfigured(member, settings.judges)) ?? settings.judges,
        providers,
        yield* Clock.currentTimeMillis,
        settings,
      );
      const available = resolved.flatMap((entry, index) =>
        entry.target ? [{ ...entry, index, target: entry.target }] : [],
      );
      const skipped = resolved
        .filter((entry) => !entry.target)
        .map((entry) => `${entry.member.model}: ${entry.unavailableReason}`);
      if (available.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No enabled judges have an available provider and model${skipped.length === 0 ? "" : ` (${skipped.join(", ")})`}. Configure Judges in Settings.`,
        });
      const focus = panel.focus ?? settings.judgeDefaultScope;
      if (input.asCoordinator && key !== undefined && own !== undefined) {
        // Claim the one launch before yielding, so two calls cannot both fan out.
        if (launching.has(key) || coordinators.get(key)?.expanded !== false)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This panel's judges are already launching.",
          });
        launching.add(key);
        // Keep each saved member’s slot across retries, even if an earlier judge ran out of quota.
        const requestId = panel.clientRequestId ?? input.clientRequestId ?? "panel";
        const tasks = yield* Effect.forEach(
          available,
          (entry, index) =>
            deps
              .delegate(scope, {
                task: `${settings.judgeInstructions}\n\nScope: ${focus}\n\nYou are independent judge ${index + 1} (${entry.member.model}). Do not read other judges' reports. Only inspect; do not edit files or delegate further. Return concrete severity-ranked file:line findings to the panel coordinator.`,
                title: `Judge ${index + 1}: ${entry.member.model}`,
                target: entry.target,
                role: "review",
                interactionMode: "inherit",
                runtimeMode: runtimeModeOn(entry.target.providerInstanceId),
                isolation: "shared",
                mode: "async",
                clientRequestId: `${requestId}:judge:${entry.index}`,
              })
              .pipe(
                // Saved as each one starts, so a restart cannot forget a running judge.
                Effect.tap((task) =>
                  Effect.sync(() => {
                    if (task.childThreadId !== null) markReviewThread(scope, task.childThreadId);
                  }),
                ),
                Effect.result,
              ),
          { concurrency: "unbounded" },
        ).pipe(Effect.ensuring(Effect.sync(() => launching.delete(key))));
        // Nothing launched leaves the coordinator able to try again.
        if (tasks.some((result) => result._tag === "Success")) {
          coordinators.set(key, { ...own, expanded: true });
          saveRoles();
        }
        return {
          tasks: tasks.flatMap((result) => (result._tag === "Success" ? [result.success] : [])),
          skipped: [
            ...skipped,
            ...tasks.flatMap((result, index) =>
              result._tag === "Failure"
                ? [`${available[index]!.member.model}: ${result.failure.message}`]
                : [],
            ),
          ],
        };
      }
      const members = available.map((entry) => ({
        ...entry.member,
        providerInstanceId: entry.target.providerInstanceId,
      }));
      const request = {
        members,
        focus,
        asCoordinator: true,
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      } satisfies OrchestratorMcpConveneJudgesInput;
      const requestJson = encodePanelRequest(request);
      // A panel picked for this call stays off the caller's account, coordinator included.
      // Its mode caps the judges it launches, so take the picked provider that allows the most.
      const picked = input.members
        ? available
            .map((entry) => entry.target)
            .toSorted(
              (left, right) =>
                runtimeModeRank(runtimeModeOn(right.providerInstanceId)) -
                runtimeModeRank(runtimeModeOn(left.providerInstanceId)),
            )[0]
        : undefined;
      const coordinator = yield* deps.delegate(scope, {
        title: "Judges panel",
        task: `Coordinate an independent panel of judges. Do not edit files or implement fixes. First call convene_judges with this exact JSON: ${requestJson}\nWait for ALL launched judges to finish using existing completion notifications; do not poll or finish while children are working. If a judge fails, report that explicitly. Do not launch replacements. Then return ONE aggregated report to your parent: deduplicate findings by underlying issue, group by severity P0/P1/P2/P3, include concrete file:line evidence and the models that agreed. Preserve disagreements and single-judge findings. Include skipped or failed models and say explicitly if no actionable findings were found. Honor the requested report format. When asked to rank changes, include a recommendation for every PR, even if no issues were found. For review-only requests, stop at recommendations. Otherwise the parent should validate findings, fix real issues, and run relevant tests.\nUnavailable judges skipped before launch: ${skipped.join(", ") || "none"}.\nReviewer rubric: ${settings.judgeInstructions}`,
        // Not "review": that would hide convene_judges from the coordinator itself.
        role: "general",
        ...(picked ? { target: picked } : {}),
        interactionMode: "inherit",
        runtimeMode: runtimeModeOn(picked?.providerInstanceId ?? scope.thread?.providerInstanceId),
        isolation: "shared",
        mode: "async",
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      });
      if (coordinator.childThreadId === null)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Judge coordinator did not create a child thread.",
        });
      const coordinatorId = coordinatorKey(scope, coordinator.childThreadId);
      // A repeated request returns the same coordinator; its progress must survive that.
      if (!coordinators.has(coordinatorId)) {
        coordinators.set(coordinatorId, { request, expanded: false });
        saveRoles();
      }
      return { tasks: [coordinator], skipped };
    }),
  };
}
