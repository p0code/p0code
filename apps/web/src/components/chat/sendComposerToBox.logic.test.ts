import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SourceControlProviderKind,
  type ServerProvider,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { boxModel, boxProject, recordedBoxLaunchRejection } from "./sendComposerToBox.logic";

const sourceId = EnvironmentId.make("source");
const targetId = EnvironmentId.make("target");
function project(
  environmentId: EnvironmentId,
  id: string,
  remote: string | null = "github.com/fixture/repo",
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: "Fixture",
    workspaceRoot: `/${id}`,
    repositoryIdentity: remote
      ? {
          canonicalKey: remote,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${remote}.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner: "fixture",
          name: "repo",
          displayName: "fixture/repo",
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
function provider(instanceId: string, driver: string, model: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: model, name: model, isDefault: true, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

describe("box destinations", () => {
  it("matches repository identity across different paths and uses scratch for unrelated projects", () => {
    const source = project(sourceId, "source-project");
    const target = project(targetId, "target-project");
    const unrelated = project(targetId, "same-title", "github.com/fixture/other");
    expect(boxProject(source, targetId, [source, unrelated, target])).toBe(target);
    expect(boxProject(source, targetId, [source, unrelated])).toBeUndefined();
    expect(boxProject({ ...source, isScratch: true }, targetId, [target])).toBeUndefined();
    expect(
      boxProject(project(sourceId, "folder", null), targetId, [
        project(targetId, "different-folder", null),
      ]),
    ).toBeUndefined();
    const subproject = (
      environmentId: EnvironmentId,
      id: string,
      root: string,
      relative: string,
    ) => {
      const entry = project(environmentId, id);
      return {
        ...entry,
        workspaceRoot: `${root}${relative}`,
        repositoryIdentity: { ...entry.repositoryIdentity!, rootPath: root },
      };
    };
    const sourceWeb = subproject(sourceId, "source-web", "/source", "/apps/web");
    const root = subproject(targetId, "root", "/target", "");
    const web = subproject(targetId, "web", "/target", "/apps/web");
    const other = subproject(targetId, "server", "/target", "/apps/server");
    expect(boxProject(sourceWeb, targetId, [other, root, web])).toBe(web);
    expect(boxProject(sourceWeb, targetId, [other, root])).toBe(root);
  });

  it("keeps a matching driver and model across different instance ids and falls back to the box default", () => {
    const target = project(targetId, "target-project");
    const requested = {
      driver: ProviderDriverKind.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("source-account"),
        model: "same-model",
      },
    };
    const matching = provider("target-account", "codex", "same-model");
    const fallback = provider("fallback", "claudeAgent", "default-model");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [matching.instanceId]: { driver: matching.driver, enabled: true },
        [fallback.instanceId]: { driver: fallback.driver, enabled: true },
      },
      defaultModelSelection: { instanceId: fallback.instanceId, model: "default-model" },
    };
    expect(boxModel(requested, target, [fallback, matching], settings).selection).toEqual({
      instanceId: matching.instanceId,
      model: "same-model",
    });
    expect(boxModel(requested, target, [fallback], settings).selection).toEqual(
      settings.defaultModelSelection,
    );
    expect(
      boxModel(
        requested,
        target,
        [fallback, { ...matching, auth: { status: "unauthenticated" } }],
        settings,
      ).selection,
    ).toEqual(settings.defaultModelSelection);
    expect(() => boxModel(requested, target, [], settings)).toThrow(
      "No provider is available on this box.",
    );
    expect(
      boxModel(requested, target, [fallback], {
        ...settings,
        defaultModelSelection: { instanceId: fallback.instanceId, model: "removed-model" },
      }).selection.model,
    ).toBe("default-model");
    expect(() => boxModel(requested, target, [{ ...fallback, models: [] }], settings)).toThrow(
      "No provider is available on this box.",
    );
    expect(() => boxModel(requested, target, [{ ...fallback, enabled: false }], settings)).toThrow(
      "No provider is available on this box.",
    );
    expect(() =>
      boxModel(requested, target, [{ ...fallback, status: "disabled" }], settings),
    ).toThrow("No provider is available on this box.");
    expect(() =>
      boxModel(
        requested,
        target,
        [
          {
            ...fallback,
            status: "warning",
            auth: { status: "authenticated", credentialStatus: "expired" },
          },
        ],
        settings,
      ),
    ).toThrow("No provider is available on this box.");
    expect(
      boxModel(
        requested,
        target,
        [{ ...fallback, status: "warning", auth: { status: "authenticated" } }],
        settings,
      ).selection,
    ).toEqual(settings.defaultModelSelection);
    expect(() =>
      boxModel(
        requested,
        target,
        [{ ...fallback, status: "warning", auth: { status: "unknown" } }],
        settings,
      ),
    ).toThrow("No provider is available on this box.");
    const subProviderProvider: ServerProvider = {
      ...fallback,
      subProviders: [{ name: "down", unavailableReason: "Fixture down" }, { name: "up" }],
      models: [
        { ...fallback.models[0]!, slug: "down-model", isDefault: true, subProvider: "down" },
        { ...fallback.models[0]!, slug: "up-model", isDefault: false, subProvider: "up" },
      ],
    };
    expect(
      boxModel(requested, target, [subProviderProvider], {
        ...settings,
        defaultModelSelection: { instanceId: fallback.instanceId, model: "down-model" },
      }).selection.model,
    ).toBe("up-model");
    expect(
      boxModel(
        requested,
        target,
        [{ ...fallback, instanceId: ProviderInstanceId.make("listed-first") }, subProviderProvider],
        {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("listed-first")]: { driver: fallback.driver, enabled: true },
          },
          defaultModelSelection: { instanceId: fallback.instanceId, model: "down-model" },
        },
      ).selection,
    ).toEqual({ instanceId: fallback.instanceId, model: "up-model" });
  });

  it("recognizes a recorded rejection after a wire round trip drops its tag", () => {
    const decodedCause = new Error("Command previously rejected");
    decodedCause.name = "OrchestratorCommandPreviouslyRejectedError";
    const decoded = new Error("Failed to launch thread", { cause: decodedCause });
    expect(recordedBoxLaunchRejection(decoded)).toBe(true);
    expect(recordedBoxLaunchRejection(new Error("boom"))).toBe(false);
  });
});
