/**
 * Dependency alerts a git host already reported, for repositories of projects p0code deployed.
 * It only relays the host's own open alerts: nothing here scans code or contacts a deployment.
 */
import {
  type DependencyAdvisorySeverity,
  type DeployError,
  type DeployRecord,
  type DeploymentAdvisoriesInput,
  type DeploymentAdvisoriesResult,
  type DeploymentAdvisory,
  type DeploymentAdvisoryProject,
  type DeploymentAdvisoryTarget,
  isDependencyAdvisoryMoreSevere,
  isDeployAccountInProfile,
  IssueOperationError,
  IssueTrackerKind,
  type OrchestrationProjectShell,
  type ProjectId,
  resolveActiveAccountProfile,
} from "@t3tools/contracts";
import type { DependencyAlertPage } from "@t3tools/source-control-core/server/IssueTracker";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DeployStore } from "../deploy/DeployStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const READ_CONCURRENCY = 4;
const NOTHING: DeploymentAdvisoriesResult = { advisories: [], unavailable: [], truncated: [] };

export class DeploymentAdvisories extends Context.Service<
  DeploymentAdvisories,
  {
    readonly list: (
      input: DeploymentAdvisoriesInput,
    ) => Effect.Effect<DeploymentAdvisoriesResult, IssueOperationError>;
  }
>()("p0/issue/DeploymentAdvisories") {}

interface DeployedProject {
  readonly project: OrchestrationProjectShell;
  readonly deployments: ReadonlyArray<DeploymentAdvisoryTarget>;
}

interface DeployedRepository {
  readonly host: string;
  readonly repository: string;
  readonly cwd: string;
  readonly tracker: IssueTrackerKind;
  readonly projects: DeployedProject[];
}

const deploymentKey = (record: DeployRecord) =>
  JSON.stringify([record.projectId, record.accountId, record.targetName, record.environment]);

const readFailed = (detail: string) => (cause: unknown) =>
  new IssueOperationError({ operation: "deploymentAdvisories", detail, cause });

/** One entry per advisory and package, holding each project's alerts under it. */
function groupAdvisories(
  read: ReadonlyArray<{ readonly from: DeployedRepository; readonly page: DependencyAlertPage }>,
): ReadonlyArray<DeploymentAdvisory> {
  const advisories = new Map<
    string,
    Omit<DeploymentAdvisory, "projects" | "severity"> & {
      severity: DependencyAdvisorySeverity;
      readonly projects: DeploymentAdvisoryProject[];
    }
  >();
  for (const { from, page } of read) {
    const alertsByAdvisory = Map.groupBy(page.alerts, (alert) =>
      JSON.stringify([alert.ghsaId, alert.ecosystem, alert.packageName]),
    );
    for (const [key, alerts] of alertsByAdvisory) {
      const { ghsaId, cveId, severity, summary, ecosystem, packageName } = alerts[0]!;
      const advisory = advisories.get(key) ?? {
        ghsaId,
        cveId,
        severity,
        summary,
        ecosystem,
        packageName,
        projects: [],
      };
      advisories.set(key, advisory);
      for (const alert of alerts) {
        if (isDependencyAdvisoryMoreSevere(alert.severity, advisory.severity))
          advisory.severity = alert.severity;
      }
      for (const { project, deployments } of from.projects) {
        advisory.projects.push({
          projectId: project.id,
          projectTitle: project.title,
          host: from.host,
          repository: from.repository,
          alerts: alerts.map(({ number, url, manifestPath, vulnerableRange, patchedVersion }) => ({
            number,
            url,
            manifestPath,
            vulnerableRange,
            patchedVersion,
          })),
          deployments,
        });
      }
    }
  }
  return [...advisories.values()];
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const deploys = yield* DeployStore;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;

  /** The last successful deployment per target, through accounts the active profile can see. */
  const visibleDeployments = Effect.fn("DeploymentAdvisories.visibleDeployments")(function* (
    current: Parameters<typeof resolveActiveAccountProfile>[0],
  ): Effect.fn.Return<
    ReadonlyMap<ProjectId, ReadonlyArray<DeploymentAdvisoryTarget>>,
    DeployError
  > {
    const profileId = resolveActiveAccountProfile(current)?.id ?? null;
    const accounts = new Set(
      (yield* deploys.listAccounts)
        .filter((account) => isDeployAccountInProfile(account, profileId))
        .map((account) => account.id),
    );
    const seen = new Set<string>();
    const byProject = new Map<ProjectId, DeploymentAdvisoryTarget[]>();
    for (const record of yield* deploys.listRecords) {
      if (record.state !== "ready" || !accounts.has(record.accountId)) continue;
      const { projectId, targetName, environment, createdAt } = record;
      const key = deploymentKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      const targets = byProject.get(projectId) ?? [];
      targets.push({ targetName, environment, deployedAt: createdAt });
      byProject.set(projectId, targets);
    }
    return byProject;
  });

  const repositoryOf = Effect.fn("DeploymentAdvisories.repositoryOf")(function* (
    project: OrchestrationProjectShell,
  ) {
    const identity =
      project.repositoryIdentity ?? (yield* repositoryIdentities.resolve(project.workspaceRoot));
    // A fork lists its upstream first; the checkout that deploys is the fork itself.
    return sourceControlDefinitions.issueBindings(identity).at(-1) ?? null;
  });

  const list: DeploymentAdvisories["Service"]["list"] = Effect.fn("DeploymentAdvisories.list")(
    function* (input) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(readFailed("The settings could not be read.")),
      );
      if (
        !current.deploymentAdvisoriesEnabled ||
        (current.activeAccountProfileId ?? null) !== input.profileId
      )
        return NOTHING;
      const deployments = yield* visibleDeployments(current).pipe(
        Effect.mapError(readFailed("The deployment history could not be read.")),
      );
      const wanted = new Set(input.projectIds.filter((id) => deployments.has(id)));
      if (wanted.size === 0) return NOTHING;
      const shells = yield* projects
        .listShells()
        .pipe(Effect.mapError(readFailed("The project list could not be read.")));

      const repositories = new Map<string, DeployedRepository>();
      for (const project of shells) {
        if (!wanted.has(project.id)) continue;
        const binding = yield* repositoryOf(project);
        if (binding === null) continue;
        const key = `${binding.host}/${binding.scope}`.toLowerCase();
        const repository = repositories.get(key) ?? {
          host: binding.host,
          repository: binding.scope,
          cwd: project.workspaceRoot,
          tracker: IssueTrackerKind.make(binding.tracker),
          projects: [],
        };
        repository.projects.push({ project, deployments: deployments.get(project.id)! });
        repositories.set(key, repository);
      }

      const reads = yield* Effect.forEach(
        repositories.values(),
        Effect.fnUntraced(function* (from) {
          const api = yield* registry.get(from.tracker);
          if (!api?.listDependencyAlerts) return null;
          // Alerts need extra access and can be off per repository, so a refusal is ordinary.
          const page = yield* api
            .listDependencyAlerts({ cwd: from.cwd, host: from.host, scope: from.repository })
            .pipe(
              Effect.catchTags({
                IssueTrackerError: (error) =>
                  Effect.logDebug("Dependency alerts were not readable.", {
                    reason: error.reason,
                  }).pipe(Effect.as(null)),
              }),
            );
          return { from, page };
        }),
        { concurrency: READ_CONCURRENCY },
      );

      const read: Array<{ readonly from: DeployedRepository; readonly page: DependencyAlertPage }> =
        [];
      const unavailable: string[] = [];
      const truncated: string[] = [];
      for (const answer of reads) {
        if (answer === null) continue;
        const { from, page } = answer;
        const name = `${from.host}/${from.repository}`;
        if (page === null) {
          unavailable.push(name);
          continue;
        }
        if (page.truncated) truncated.push(name);
        read.push({ from, page });
      }
      return { advisories: groupAdvisories(read), unavailable, truncated };
    },
  );

  return DeploymentAdvisories.of({ list });
});

export const layer = Layer.effect(DeploymentAdvisories, make);
