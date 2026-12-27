import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  derivePhysicalProjectKey,
  SCRATCH_PROJECT_SCOPE_KEY,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  filterSidebarProjectScopeKeysByEnvironment,
  labelScratchProjectGroups,
  resolveSidebarProjectScopeKeys,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("dedupes stale project rows before logical grouping", () => {
    const staleWithoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-stale"),
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [staleWithoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect(snapshots[0]?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(snapshots[0]?.memberProjectRefs).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const [pickerEntry] = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
    });
    expect(pickerEntry?.isPreferred).toBe(true);
    expect(pickerEntry?.targetProject.id).toBe(canonical.id);
  });

  it("keeps each machine's No project on its own row and scope", () => {
    const localScratch = makeProject({
      id: ProjectId.make("scratch-local"),
      title: "No project",
      workspaceRoot: "/local/scratch",
      isScratch: true,
    });
    // A legacy scratch home from the same machine joins the local row.
    const legacyScratch = makeProject({
      id: ProjectId.make("scratch-legacy"),
      title: "No project",
      workspaceRoot: "/local/.t3/scratch",
      isScratch: true,
      // Even a scratch folder inside a checkout never joins the checkout's group.
      repositoryIdentity,
    });
    const remoteScratch = makeProject({
      id: ProjectId.make("scratch-remote"),
      environmentId: remoteEnvironmentId,
      title: "No project",
      workspaceRoot: "/remote/scratch",
      isScratch: true,
    });
    const ordinary = makeProject({ id: ProjectId.make("ordinary"), repositoryIdentity });
    const groups = buildSidebarProjectSnapshots({
      projects: [localScratch, legacyScratch, remoteScratch, ordinary],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const scratchGroups = groups.filter((group) => group.isScratch);
    expect(scratchGroups.map((group) => group.memberProjectRefs)).toEqual([
      [
        { environmentId: primaryEnvironmentId, projectId: localScratch.id },
        { environmentId: primaryEnvironmentId, projectId: legacyScratch.id },
      ],
      [{ environmentId: remoteEnvironmentId, projectId: remoteScratch.id }],
    ]);
    expect(new Set(scratchGroups.map((group) => group.projectKey)).size).toBe(2);

    // The scratch checkout is not in the repository group, only the real project is.
    const repositoryGroup = groups.find(
      (group) => group.projectKey === repositoryIdentity.canonicalKey,
    )!;
    expect(repositoryGroup.memberProjectRefs).toEqual([
      { environmentId: primaryEnvironmentId, projectId: ordinary.id },
    ]);

    // A merged "No project" scope saved before the split still selects both machines.
    expect(
      resolveSidebarProjectScopeKeys({
        groups,
        keys: [SCRATCH_PROJECT_SCOPE_KEY],
        settings: defaultGroupingSettings,
      }).sort(),
    ).toEqual(scratchGroups.map((group) => group.projectKey).sort());
    // A scope saved under the old per-project scratch key still finds its machine's row.
    expect(
      resolveSidebarProjectScopeKeys({
        groups,
        keys: [derivePhysicalProjectKey(legacyScratch)],
        settings: defaultGroupingSettings,
      }),
    ).toEqual([scratchGroups[0]!.projectKey]);
    expect(
      resolveSidebarProjectScopeKeys({
        groups,
        keys: [scratchGroups[1]!.projectKey],
        settings: defaultGroupingSettings,
      }),
    ).toEqual([scratchGroups[1]!.projectKey]);
  });

  it("names the machine on each No project row when several show", () => {
    const local = makeProject({
      id: ProjectId.make("scratch-local"),
      title: "No project",
      workspaceRoot: "/local/scratch",
      isScratch: true,
    });
    const remote = makeProject({
      id: ProjectId.make("scratch-remote"),
      environmentId: remoteEnvironmentId,
      title: "No project",
      workspaceRoot: "/remote/scratch",
      isScratch: true,
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [local, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === primaryEnvironmentId ? "Studio" : "Laptop",
    });
    const labeled = labelScratchProjectGroups(groups, (environmentId) =>
      environmentId === primaryEnvironmentId ? "Studio" : "Laptop",
    );
    expect(labeled.map((group) => group.displayName)).toEqual([
      "No project · Studio",
      "No project · Laptop",
    ]);
    expect(
      labelScratchProjectGroups(groups.slice(0, 1), () => "Studio").map(
        (group) => group.displayName,
      ),
    ).toEqual(["No project"]);
  });

  it("keeps the current environment when available and falls back otherwise", () => {
    const currentPrimary = makeProject({ repositoryIdentity });
    const currentRemote = makeProject({
      id: ProjectId.make("current-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const destinationRepositoryIdentity = {
      canonicalKey: "github.com/example/destination",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/destination.git",
      },
    };
    const destinationPrimary = makeProject({
      id: ProjectId.make("destination-primary"),
      title: "destination",
      workspaceRoot: "/tmp/destination",
      repositoryIdentity: destinationRepositoryIdentity,
    });
    const destinationRemoteIdentity = {
      ...destinationRepositoryIdentity,
      rootPath: "/remote/destination",
    };
    const destinationRemoteSubfolder = makeProject({
      id: ProjectId.make("destination-remote-subfolder"),
      environmentId: remoteEnvironmentId,
      title: "destination-app",
      workspaceRoot: "/remote/destination/app",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const destinationRemote = makeProject({
      id: ProjectId.make("destination-remote"),
      environmentId: remoteEnvironmentId,
      title: "destination",
      workspaceRoot: "/remote/destination",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const fallbackPrimary = makeProject({
      id: ProjectId.make("fallback-primary"),
      title: "fallback",
      workspaceRoot: "/tmp/fallback",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        currentPrimary,
        currentRemote,
        destinationPrimary,
        destinationRemoteSubfolder,
        destinationRemote,
        fallbackPrimary,
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const entries = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: currentRemote.id,
      },
    });
    const destination = entries.find(
      (entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey,
    );
    const fallback = entries.find((entry) => entry.group.displayName === "fallback");

    expect(destination?.targetProject).toMatchObject({
      environmentId: remoteEnvironmentId,
      id: destinationRemote.id,
    });
    expect(fallback?.targetProject).toMatchObject({
      environmentId: primaryEnvironmentId,
      id: fallbackPrimary.id,
    });
  });
});

describe("sidebar environment filter", () => {
  it("keeps the project when switching machines through an empty selection", () => {
    const input = {
      projects: [
        makeProject({ repositoryIdentity }),
        makeProject({ environmentId: remoteEnvironmentId, repositoryIdentity }),
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    };
    const environmentIds = [primaryEnvironmentId, remoteEnvironmentId];
    const groups = buildSidebarProjectSnapshots({
      ...input,
      excludedEnvironmentIds: new Set([remoteEnvironmentId]),
    });
    const keys = [groups[0]!.projectKey];
    const change = { groups, keys, environmentIds, settings: defaultGroupingSettings };
    const remoteOnly = new Set([primaryEnvironmentId]);
    expect(
      filterSidebarProjectScopeKeysByEnvironment({ ...change, excludedEnvironmentIds: remoteOnly }),
    ).toEqual([]);
    const none = new Set(environmentIds);
    expect(
      filterSidebarProjectScopeKeysByEnvironment({ ...change, excludedEnvironmentIds: none }),
    ).toEqual(keys);
    const restored = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      groups: buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: none }),
      excludedEnvironmentIds: remoteOnly,
    });
    expect(restored).toEqual(keys);
    const [remote] = buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: remoteOnly });
    expect(remote?.projectKey).toBe(keys[0]);
    expect(remote?.memberProjectRefs).toEqual([
      expect.objectContaining({ environmentId: remoteEnvironmentId }),
    ]);
  });
});
