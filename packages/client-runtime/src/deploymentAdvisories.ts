import {
  type DeploymentAdvisoriesResult,
  type DeploymentAdvisory,
  type DeploymentAdvisoryProject,
  type EnvironmentId,
  isDependencyAdvisoryMoreSevere,
} from "@t3tools/contracts";

export interface EnvironmentAdvisoryProject extends DeploymentAdvisoryProject {
  readonly environmentId: EnvironmentId;
}

export interface MergedDeploymentAdvisory extends Omit<DeploymentAdvisory, "projects"> {
  readonly key: string;
  readonly projects: ReadonlyArray<EnvironmentAdvisoryProject>;
}

/** One notice per advisory and package across every machine, most severe first; `host` narrows. */
export function mergeDeploymentAdvisories(
  answers: ReadonlyArray<readonly [EnvironmentId, DeploymentAdvisoriesResult]>,
  host?: string,
) {
  const onHost = (name: string) => host === undefined || name.toLowerCase() === host.toLowerCase();
  const merged = new Map<string, MergedDeploymentAdvisory>();
  for (const [environmentId, answer] of answers) {
    for (const advisory of answer.advisories) {
      const key = JSON.stringify([advisory.ghsaId, advisory.ecosystem, advisory.packageName]);
      const held = merged.get(key);
      const projects = advisory.projects
        .filter((project) => onHost(project.host))
        .map((project) => ({ ...project, environmentId }));
      if (projects.length === 0) continue;
      merged.set(key, {
        ...advisory,
        severity:
          held && isDependencyAdvisoryMoreSevere(held.severity, advisory.severity)
            ? held.severity
            : advisory.severity,
        key,
        projects: [...(held?.projects ?? []), ...projects],
      });
    }
  }
  const repositories = (pick: "unavailable" | "truncated") => [
    ...new Set(
      answers
        .flatMap(([, answer]) => answer[pick].map((name) => name.toLowerCase()))
        .filter((name) => onHost(name.split("/")[0]!)),
    ),
  ];
  return {
    advisories: [...merged.values()].sort((a, b) =>
      a.severity === b.severity
        ? a.packageName.localeCompare(b.packageName) || a.ghsaId.localeCompare(b.ghsaId)
        : isDependencyAdvisoryMoreSevere(a.severity, b.severity)
          ? -1
          : 1,
    ),
    unavailable: repositories("unavailable"),
    truncated: repositories("truncated"),
  };
}

export const advisoryPatchedVersions = (project: DeploymentAdvisoryProject) => [
  ...new Set(project.alerts.flatMap((alert) => alert.patchedVersion ?? [])),
];

/** Host and repository text goes into a prompt, so it stays on one line and inside its quotes. */
const quoted = (value: string) =>
  `\`${value
    .replace(/[`\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 300)}\``;

/** The draft for a routine update. It stays English, as every prompt does, and is never sent here. */
export function dependencyUpdatePrompt(
  advisory: Pick<
    MergedDeploymentAdvisory,
    "ghsaId" | "cveId" | "severity" | "ecosystem" | "packageName"
  >,
  project: DeploymentAdvisoryProject,
): string {
  const ids = [advisory.cveId, advisory.ghsaId].flatMap((id) => (id ? [quoted(id)] : []));
  return [
    `Update the ${quoted(advisory.packageName)} dependency (${quoted(advisory.ecosystem)}) in this project.`,
    "",
    `GitHub Dependabot reports ${ids.join(" / ")} (${advisory.severity}) on the default branch of ${quoted(`${project.host}/${project.repository}`)}:`,
    ...project.alerts.map((alert) =>
      [
        `- Alert #${alert.number}`,
        ...(alert.manifestPath ? [`in ${quoted(alert.manifestPath)}`] : []),
        ...(alert.vulnerableRange ? [`affected range ${quoted(alert.vulnerableRange)}`] : []),
        alert.patchedVersion
          ? `first patched version ${quoted(alert.patchedVersion)}`
          : "no patched version reported",
      ].join(", "),
    ),
    "",
    "First check which version this checkout resolves. The alert describes the repository's default branch, not necessarily what is deployed.",
    "Then use the project's own package manager to move to a compatible patched version, keep the change to this dependency and what it requires, and run the relevant tests.",
    "Summarize the version change and any breaking changes. Do not deploy, push, or open an issue or pull request.",
  ].join("\n");
}
