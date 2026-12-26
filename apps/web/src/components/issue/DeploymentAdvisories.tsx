import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  advisoryPatchedVersions,
  dependencyUpdatePrompt,
  type EnvironmentAdvisoryProject,
  type MergedDeploymentAdvisory,
} from "@t3tools/client-runtime/deployment-advisories";
import type { DependencyAdvisorySeverity } from "@t3tools/contracts";
import { ChevronRightIcon, ShieldAlertIcon } from "lucide-react";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { Fragment, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Separator } from "~/components/ui/separator";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { type DeploymentAdvisoryTarget, useDeploymentAdvisories } from "~/state/issues";

const PAGE_SIZE = 20;

const SEVERITY = {
  critical: { label: msg({ context: "alert severity" })`Critical`, variant: "error" },
  high: { label: msg({ context: "alert severity" })`High`, variant: "warning" },
  medium: { label: msg({ context: "alert severity" })`Medium`, variant: "outline" },
  low: { label: msg({ context: "alert severity" })`Low`, variant: "outline" },
} as const satisfies Record<DependencyAdvisorySeverity, unknown>;

/** Alerts GitHub already reported for deployed projects. Nothing shows when there are none. */
export function DeploymentAdvisories({
  targets,
  host,
}: {
  targets: ReadonlyArray<DeploymentAdvisoryTarget>;
  /** The page's tracker filter. */
  host: string | undefined;
}) {
  const gt = useGT();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { advisories, unavailable, truncated, failed } = useDeploymentAdvisories(targets, host);
  const incomplete = failed || unavailable.length > 0;

  if (advisories.length === 0) {
    return incomplete ? <UnreadAlerts repositories={unavailable} /> : null;
  }

  const critical = advisories.filter((advisory) => advisory.severity === "critical").length;
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-w-0 items-center gap-1.5 self-start rounded-md px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 group-data-panel-open:rotate-90"
        />
        <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">
          <T>Alerts for deployed projects</T>
        </span>
        <span className="font-normal tabular-nums">{advisories.length}</span>
        {critical > 0 ? <Badge variant="error">{gt`${{ count: critical }} critical`}</Badge> : null}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <p className="px-3 py-1 text-xs text-muted-foreground">
          <T>
            Reported by GitHub Dependabot for each repository's default branch. The deployed version
            may differ.
          </T>
        </p>
        {advisories.slice(0, limit).map((advisory, index) => (
          <Fragment key={advisory.key}>
            {index > 0 ? <Separator /> : null}
            <AdvisoryRow advisory={advisory} />
          </Fragment>
        ))}
        {advisories.length > limit ? (
          <Button
            size="sm"
            variant="ghost-muted"
            onClick={() => setLimit((current) => current + PAGE_SIZE)}
          >
            <T>Show more</T>
          </Button>
        ) : null}
        {incomplete ? <UnreadAlerts repositories={unavailable} /> : null}
        {truncated.length > 0 ? (
          <p className="px-3 pt-2 text-xs text-muted-foreground">
            <T>
              More alerts are open on GitHub for <Var>{truncated.join(", ")}</Var>.
            </T>
          </p>
        ) : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** Says so quietly: an empty list must not read as "no alerts" when some were not read. */
function UnreadAlerts({ repositories }: { repositories: ReadonlyArray<string> }) {
  return (
    <p className="px-3 py-1 text-xs text-muted-foreground">
      {repositories.length > 0 ? (
        <T>
          Dependency alerts couldn't be read for <Var>{repositories.join(", ")}</Var>.
        </T>
      ) : (
        <T>Some deployed projects' dependency alerts couldn't be read.</T>
      )}
    </p>
  );
}

function AdvisoryRow({ advisory }: { advisory: MergedDeploymentAdvisory }) {
  const resolve = useMessages();
  const severity = SEVERITY[advisory.severity];
  return (
    <article className="flex flex-col gap-1.5 px-3 py-2.5 text-sm">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Badge variant={severity.variant}>{resolve(severity.label)}</Badge>
        <span className="min-w-0 font-medium break-all">{advisory.packageName}</span>
        <span className="font-mono text-xs text-muted-foreground">
          {advisory.cveId ?? advisory.ghsaId}
        </span>
        <span className="min-w-0 basis-full truncate text-xs text-muted-foreground">
          {advisory.summary}
        </span>
      </div>
      {advisory.projects.map((project) => (
        <AffectedProject
          key={`${project.environmentId}:${project.projectId}`}
          advisory={advisory}
          project={project}
        />
      ))}
    </article>
  );
}

function AffectedProject({
  advisory,
  project,
}: {
  advisory: MergedDeploymentAdvisory;
  project: EnvironmentAdvisoryProject;
}) {
  const gt = useGT();
  const newThread = useNewThreadHandler();
  const patched = advisoryPatchedVersions(project);
  const [first] = project.alerts;

  const draftUpdate = async () => {
    const prompt = dependencyUpdatePrompt(advisory, project);
    const opened = await newThread(scopeProjectRef(project.environmentId, project.projectId), {
      prompt,
    }).catch(() => {
      toastManager.add({
        type: "error",
        title: m(msg("p0code could not open a new thread.")),
      });
      return null;
    });
    if (opened === null) return;
    // The handler never overwrites text the user already wrote in the project's draft.
    if (useComposerDraftStore.getState().getComposerDraft(opened.draftId)?.prompt === prompt)
      return;
    toastManager.add({
      type: "info",
      title: m(msg("Your existing draft was kept")),
      description: m(msg("Send or clear it, then draft the update again.")),
    });
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1 basis-64">
        <span className="text-foreground">{project.projectTitle}</span> · {project.repository}
        {project.deployments.map((deployment) => (
          <Fragment
            key={`${deployment.targetName}:${deployment.environment}:${deployment.deployedAt}`}
          >
            {" · "}
            {deployment.environment === "production"
              ? gt`${{ target: deployment.targetName }} production`
              : gt`${{ target: deployment.targetName }} preview`}{" "}
            <RelativeTime timestamp={deployment.deployedAt} />
          </Fragment>
        ))}
      </span>
      <span>
        {patched.length > 0
          ? gt`Patched in ${{ versions: patched.join(", ") }}`
          : gt`No patched version reported`}
      </span>
      {first ? (
        <a
          href={first.url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          {gt`${plural(
            { count: project.alerts.length },
            {
              one: "Dependabot alert",
              other: part`First of ${{ count: project.alerts.length }} Dependabot alerts`,
            },
          )}`}
        </a>
      ) : null}
      {patched.length > 0 ? (
        <Button size="xs" variant="outline" onClick={() => void draftUpdate()}>
          <T>Draft update</T>
        </Button>
      ) : null}
    </div>
  );
}
