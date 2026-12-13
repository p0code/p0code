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

export function boxModel(
  input: Pick<ComposerBoxesInput, "modelSelection" | "driver">,
  project: EnvironmentProject,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
) {
  const usable = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.models.length > 0 &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      provider.availability !== "unavailable" &&
      !(
        provider.status === "warning" &&
        provider.auth.credentialStatus === "expired" &&
        provider.auth.canRenewCredential !== true
      ) &&
      resolveProjectProviderInstanceEnabled(settings, project.id, provider.instanceId),
  );
  const matching =
    usable.find(
      (provider) =>
        provider.driver === input.driver &&
        provider.models.some(
          (model) =>
            model.slug === input.modelSelection.model ||
            model.aliases?.includes(input.modelSelection.model),
        ) &&
        provider.instanceId === input.modelSelection.instanceId,
    ) ??
    usable.find(
      (provider) =>
        provider.driver === input.driver &&
        provider.models.some(
          (model) =>
            model.slug === input.modelSelection.model ||
            model.aliases?.includes(input.modelSelection.model),
        ),
    );
  const preferred = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  const fallback =
    preferred &&
    usable.some(
      (provider) =>
        provider.instanceId === preferred.instanceId &&
        provider.models.some(
          (model) => model.slug === preferred.model || model.aliases?.includes(preferred.model),
        ),
    )
      ? preferred
      : resolveProjectDefaultProviderModelSelection(usable, settings, project.id);
  const selection = matching
    ? { ...input.modelSelection, instanceId: matching.instanceId }
    : fallback;
  const provider = usable.find((entry) => entry.instanceId === selection?.instanceId);
  if (!selection || !provider) throw new Error(m(msg("No provider is available on this box.")));
  return { selection, provider };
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
    if ("_tag" in cause && cause._tag === "OrchestratorCommandPreviouslyRejectedError") return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}
