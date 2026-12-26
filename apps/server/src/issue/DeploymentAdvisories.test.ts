import { describe, expect, it } from "@effect/vitest";
import {
  AccountProfileId,
  type DeployAccount,
  type DeployRecord,
  IssueTrackerKind,
  type OrchestrationProjectShell,
  PluginId,
  ProjectId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  type DependencyAlert,
  type IssueTrackerApi,
  IssueTrackerError,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DeployStore } from "../deploy/DeployStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeploymentAdvisories from "./DeploymentAdvisories.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const WORK = AccountProfileId.make("work");
const HOME = AccountProfileId.make("home");

const project = (id: string, repository: string): OrchestrationProjectShell => ({
  id: ProjectId.make(id),
  title: id,
  workspaceRoot: `/fake/${id}`,
  repositoryIdentity: {
    canonicalKey: `github.com/${repository}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://github.com/${repository}.git`,
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: repository,
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
});

const account = (id: string, profileIds: ReadonlyArray<AccountProfileId>): DeployAccount => ({
  id,
  pluginId: PluginId.make("fake-deploy"),
  label: null,
  teamId: null,
  enabled: true,
  profileIds,
  createdAt: "2026-07-01T00:00:00Z",
});

const record = (
  projectId: string,
  accountId: string,
  state: DeployRecord["state"],
  createdAt: string,
): DeployRecord => ({
  pluginId: PluginId.make("fake-deploy"),
  accountId,
  deploymentId: `${projectId}-${createdAt}`,
  projectId: ProjectId.make(projectId),
  threadId: null,
  targetKind: "worker",
  targetName: `${projectId}-app`,
  environment: "production",
  branch: null,
  url: null,
  state,
  createdAt,
});

const alert = (number: number, overrides: Partial<DependencyAlert> = {}): DependencyAlert => ({
  ghsaId: "GHSA-fake-0000-0001",
  cveId: "CVE-2026-00001",
  severity: "critical",
  summary: "Fixture advisory",
  ecosystem: "npm",
  packageName: "fixture-package",
  number,
  url: `https://github.com/acme/repo/security/dependabot/${number}`,
  manifestPath: "package-lock.json",
  vulnerableRange: "< 1.2.3",
  patchedVersion: "1.2.3",
  ...overrides,
});

const projects = [
  project("web", "acme/web"),
  project("api", "acme/api"),
  project("private", "acme/private"),
  project("home", "acme/home"),
  project("failed", "acme/failed"),
  project("undeployed", "acme/undeployed"),
];
const every = projects.map(({ id }) => id);

const run = (
  input: {
    readonly profileId: AccountProfileId | null;
    readonly projectIds: ReadonlyArray<ProjectId>;
  },
  enabled = true,
) =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const tracker: Pick<IssueTrackerApi, "kind" | "listDependencyAlerts"> = {
      kind: GITHUB,
      listDependencyAlerts: ({ scope }) => {
        reads.push(scope);
        return scope === "acme/private"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: GITHUB,
                operation: "listDependencyAlerts",
                reason: "failed",
                detail: "Refused.",
              }),
            )
          : Effect.succeed({
              alerts:
                scope === "acme/web"
                  ? [alert(1), alert(2, { manifestPath: "docs/package-lock.json" })]
                  : [alert(7, { severity: "high" })],
              truncated: false,
            });
      },
    };
    const service = yield* DeploymentAdvisories.DeploymentAdvisories.pipe(
      Effect.provide(
        DeploymentAdvisories.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.ServerSettingsService.layerTest({
                deploymentAdvisoriesEnabled: enabled,
                accountProfiles: [
                  { id: WORK, name: "Work" },
                  { id: HOME, name: "Home" },
                ],
                activeAccountProfileId: WORK,
              }),
              Layer.mock(DeployStore)({
                listAccounts: Effect.succeed([account("w", [WORK]), account("h", [HOME])]),
                listRecords: Effect.succeed([
                  record("web", "w", "error", "2026-07-04T00:00:00Z"),
                  record("web", "w", "ready", "2026-07-03T00:00:00Z"),
                  record("web", "w", "ready", "2026-07-02T00:00:00Z"),
                  record("api", "w", "ready", "2026-07-02T00:00:00Z"),
                  record("private", "w", "ready", "2026-07-02T00:00:00Z"),
                  record("home", "h", "ready", "2026-07-02T00:00:00Z"),
                  record("failed", "w", "error", "2026-07-02T00:00:00Z"),
                ]),
              }),
              Layer.mock(ProjectService.ProjectService)({
                listShells: () => Effect.succeed(projects),
              }),
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
              Layer.succeed(
                IssueTrackerRegistry.IssueTrackerRegistry,
                IssueTrackerRegistry.fromTrackers([tracker as IssueTrackerApi]),
              ),
            ),
          ),
        ),
      ),
    );
    return { result: yield* service.list(input), reads: reads.sort() };
  });

describe("DeploymentAdvisories", () => {
  it.effect("reads only visible deployed projects and reports each advisory once", () =>
    Effect.gen(function* () {
      const { result, reads } = yield* run({ profileId: WORK, projectIds: every });

      expect(reads).toEqual(["acme/api", "acme/private", "acme/web"]);
      expect(result.unavailable).toEqual(["github.com/acme/private"]);
      expect(result.advisories).toHaveLength(1);
      expect(result.advisories[0]).toMatchObject({ cveId: "CVE-2026-00001", severity: "critical" });
      expect(
        result.advisories[0]!.projects.map(({ projectId, alerts, deployments }) => ({
          projectId,
          alerts: alerts.map(({ number }) => number),
          deployedAt: deployments.map(({ deployedAt }) => deployedAt),
        })),
      ).toEqual([
        { projectId: "web", alerts: [1, 2], deployedAt: ["2026-07-03T00:00:00Z"] },
        { projectId: "api", alerts: [7], deployedAt: ["2026-07-02T00:00:00Z"] },
      ]);
    }),
  );

  it.effect("makes no alert read while off, for hidden projects, or for another profile", () =>
    Effect.gen(function* () {
      const answers = [
        yield* run({ profileId: WORK, projectIds: every }, false),
        yield* run({ profileId: WORK, projectIds: [] }),
        yield* run({ profileId: HOME, projectIds: every }),
      ];
      for (const { result, reads } of answers) {
        expect(reads).toEqual([]);
        expect(result).toEqual({ advisories: [], unavailable: [], truncated: [] });
      }
    }),
  );
});
