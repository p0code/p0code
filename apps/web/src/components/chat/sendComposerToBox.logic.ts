import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  deriveLogicalProjectKeyFromSettings,
  isRepositoryRootProject,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  wasBootstrapThreadDeleted,
  wasBootstrapThreadNotCreated,
  wasLaunchThreadIdTaken,
} from "@t3tools/client-runtime/errors";
import {
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import type { ComposerBoxesInput } from "./sendComposerToBox";

export function boxProject(
  source: EnvironmentProject | undefined,
  environmentId: EnvironmentId,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  if (!source || source.isScratch) return undefined;
  const destinations = projects
    .filter((project) => project.environmentId === environmentId && !project.isScratch)
    .toSorted(
      (left, right) =>
        left.workspaceRoot.localeCompare(right.workspaceRoot) || left.id.localeCompare(right.id),
    );
  const identity = destinations.find((project) => project.id === source.id);
  if (identity) return identity;
  const grouping = {
    sidebarProjectGroupingMode: "repository_path" as const,
    sidebarProjectGroupingOverrides: {},
  };
  const key = deriveLogicalProjectKeyFromSettings(source, grouping);
  const exact = destinations.find(
    (project) => deriveLogicalProjectKeyFromSettings(project, grouping) === key,
  );
  if (exact) return exact;
  const repository = { ...grouping, sidebarProjectGroupingMode: "repository" as const };
  const repositoryKey = deriveLogicalProjectKeyFromSettings(source, repository);
  return destinations.find(
    (project) =>
      project.environmentId === environmentId &&
      isRepositoryRootProject(project) &&
      deriveLogicalProjectKeyFromSettings(project, repository) === repositoryKey,
  );
}

function modelEntryUsable(
  provider: ServerProvider,
  model: ServerProvider["models"][number],
): boolean {
  return (
    model.subProvider === undefined ||
    provider.subProviders === undefined ||
    provider.subProviders.some(
      (subProvider) =>
        subProvider.name === model.subProvider && subProvider.unavailableReason === undefined,
    )
  );
}

function modelUsable(provider: ServerProvider, modelSlug: string | undefined): boolean {
  return provider.models.some(
    (model) =>
      (model.slug === modelSlug || model.aliases?.includes(modelSlug ?? "")) &&
      modelEntryUsable(provider, model),
  );
}

function firstUsableModel(provider: ServerProvider): string | undefined {
  const usableModels = provider.models.filter((model) => modelEntryUsable(provider, model));
  return (usableModels.find((model) => model.isDefault) ?? usableModels[0])?.slug;
}

/** Mirrors the picker-ready rules so a box send never picks a provider the picker would hide. */
function providerUsable(
  provider: ServerProvider,
  settings: ServerSettings,
  projectId: EnvironmentProject["id"],
): boolean {
  if (
    !provider.enabled ||
    provider.availability === "unavailable" ||
    provider.models.length === 0 ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
  )
    return false;
  if (provider.status === "ready")
    return provider.installed && provider.auth.status !== "unauthenticated";
  if (provider.status === "warning") {
    const usableSubProviders = new Set(
      provider.subProviders
        ?.filter((subProvider) => subProvider.unavailableReason === undefined)
        .map((subProvider) => subProvider.name),
    );
    if (
      provider.models.some(
        (model) => model.subProvider !== undefined && usableSubProviders.has(model.subProvider),
      )
    )
      return true;
    if (provider.subProviders !== undefined) return false;
    if (provider.modelsRetained === true) return true;
    return (
      provider.installed &&
      provider.auth.status === "authenticated" &&
      !(provider.auth.credentialStatus === "expired" && provider.auth.canRenewCredential !== true)
    );
  }
  return provider.modelsRetained === true && provider.subProviders === undefined;
}

export function boxModel(
  input: Pick<ComposerBoxesInput, "modelSelection" | "driver">,
  project: EnvironmentProject,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
) {
  const usable = providers.filter((provider) => providerUsable(provider, settings, project.id));
  const matching =
    usable.find(
      (provider) =>
        provider.driver === input.driver &&
        modelUsable(provider, input.modelSelection.model) &&
        provider.instanceId === input.modelSelection.instanceId,
    ) ??
    usable.find(
      (provider) =>
        provider.driver === input.driver && modelUsable(provider, input.modelSelection.model),
    );
  const preferred = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  const preferredProvider = preferred
    ? usable.find((provider) => provider.instanceId === preferred.instanceId)
    : undefined;
  // Stay on the destination's default provider when only its default model is unusable.
  const preferredModel =
    preferred && preferredProvider && !modelUsable(preferredProvider, preferred.model)
      ? firstUsableModel(preferredProvider)
      : undefined;
  const fallback =
    preferred && preferredProvider && modelUsable(preferredProvider, preferred.model)
      ? preferred
      : preferredProvider && preferredModel !== undefined
        ? { instanceId: preferredProvider.instanceId, model: preferredModel }
        : resolveProjectDefaultProviderModelSelection(usable, settings, project.id);
  const selection = matching
    ? { ...input.modelSelection, instanceId: matching.instanceId }
    : fallback;
  const provider = usable.find((entry) => entry.instanceId === selection?.instanceId);
  if (selection && provider && modelUsable(provider, selection.model))
    return { selection, provider };
  for (const candidate of usable) {
    const model = firstUsableModel(candidate);
    if (model !== undefined)
      return { selection: { instanceId: candidate.instanceId, model }, provider: candidate };
  }
  throw new Error(m(msg("No provider is available on this box.")));
}

export function recordedBoxLaunchRejection(error: unknown): boolean {
  if (
    wasBootstrapThreadDeleted(error) ||
    wasBootstrapThreadNotCreated(error) ||
    wasLaunchThreadIdTaken(error)
  )
    return true;
  let cause = error;
  for (let depth = 0; depth < 8 && typeof cause === "object" && cause !== null; depth++) {
    // A wire-decoded defect cause keeps its name but loses the server-side _tag.
    if (
      ("_tag" in cause && cause._tag === "OrchestratorCommandPreviouslyRejectedError") ||
      ("name" in cause && cause.name === "OrchestratorCommandPreviouslyRejectedError")
    )
      return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}
