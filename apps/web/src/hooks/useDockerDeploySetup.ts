import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DeployOverview, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { deployEnvironment } from "../state/deploy";
import { useAtomCommand } from "../state/use-atom-command";

/** A Docker app name that fits `[a-z0-9-]{0,48}` and does not take another project's app. */
function dockerAppNameFor(
  projectTitle: string,
  projectId: ProjectId,
  overview: DeployOverview,
): string {
  const slug =
    projectTitle
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "app";
  const taken = new Set(
    Object.entries(overview.mappings)
      .filter(([mappedProjectId]) => mappedProjectId !== projectId)
      .map(([, mapping]) => mapping.targetId),
  );
  return taken.has(slug) ? `${slug}-${projectId.slice(0, 4)}`.slice(0, 48) : slug;
}

export type DockerDeploySetupResult =
  | { readonly _tag: "started" }
  | { readonly _tag: "approval-required" }
  | { readonly _tag: "failed"; readonly message: string };

/**
 * The one-click Docker path: link a Docker account when none is linked, map this project to a
 * Docker app named after it, then deploy the working tree. The Docker provider builds the
 * project's Dockerfile, or writes one for its framework.
 */
export function useDockerDeploySetup() {
  const link = useAtomCommand(deployEnvironment.link, { reportFailure: false });
  const mapProject = useAtomCommand(deployEnvironment.mapProject, { reportFailure: false });
  const start = useAtomCommand(deployEnvironment.start, { reportFailure: false });

  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly overview: DeployOverview;
    readonly threadId?: ThreadId;
  }): Promise<DockerDeploySetupResult> => {
    const existing = input.overview.accounts.find(
      (account) =>
        account.pluginId === "docker" &&
        account.enabled !== false &&
        account.status.state === "linked",
    );
    let accountId = existing?.id;
    if (accountId === undefined) {
      const linked = await link({
        environmentId: input.environmentId,
        input: { pluginId: "docker" },
      });
      if (linked._tag === "Failure") {
        return { _tag: "failed", message: failureText(linked, "Could not link Docker.") };
      }
      accountId = linked.value.accountId;
    }
    const targetId = dockerAppNameFor(input.projectTitle, input.projectId, input.overview);
    const mapped = await mapProject({
      environmentId: input.environmentId,
      input: {
        projectId: input.projectId,
        mapping: {
          accountId,
          targetKind: "docker-app",
          targetId,
          targetName: input.projectTitle,
          defaultEnvironment: "production",
        },
      },
    });
    if (mapped._tag === "Failure") {
      return { _tag: "failed", message: failureText(mapped, "Could not set the deploy target.") };
    }
    const started = await start({
      environmentId: input.environmentId,
      input: {
        projectId: input.projectId,
        accountId,
        environment: "production",
        sourceKind: "local-build",
        ...(input.threadId === undefined ? {} : { sourceThreadId: input.threadId }),
      },
    });
    if (started._tag === "Failure") {
      return { _tag: "failed", message: failureText(started, "The deploy did not start.") };
    }
    return started.value._tag === "approval-required"
      ? { _tag: "approval-required" }
      : { _tag: "started" };
  };
}

const failureText = (
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};
