import { useAtomValue } from "@effect/atom-react";
import { deployAccountDisplayName } from "@t3tools/client-runtime/state/deploy";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DeployDiscoveredTarget,
  DeployDiscoveryMatch,
  DeployOverview,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { LinkIcon } from "lucide-react";
import { useState } from "react";

import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

function matchLabel(gt: ReturnType<typeof useGT>, match: DeployDiscoveryMatch): string {
  switch (match) {
    case "vercel-link":
      return gt`linked with vercel link`;
    case "repository":
      return gt`same Git repository`;
    case "name":
      return gt`same name`;
  }
}

/**
 * Existing Vercel and Dokploy apps in the active profile's accounts that look like this project's.
 * Linking only maps the project to one; nothing is created and nothing deploys until asked.
 * Renders phrasing elements only, so it can sit in a settings row's description paragraph.
 */
export function DeployExistingTargets({
  environmentId,
  projectId,
  overview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly overview: DeployOverview;
}) {
  const gt = useGT();
  const canLink = useAtomValue(deployEnvironment.linkExisting.permissionAtom(environmentId));
  const linkExisting = useAtomCommand(deployEnvironment.linkExisting, { reportFailure: false });
  const query = useEnvironmentQuery(
    deployEnvironment.discover({ environmentId, input: { projectId } }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = query.data?.targets ?? [];

  if (query.isPending && query.data === null) {
    return (
      <span className="block text-xs text-muted-foreground">
        <T>Looking for existing apps…</T>
      </span>
    );
  }
  const problems = query.data?.failures ?? [];
  const notice =
    query.error ??
    (problems.length
      ? gt`Some accounts could not be checked. Check their connection in Deploy settings.`
      : null);
  if (targets.length === 0) return notice ? <span role="status">{notice}</span> : null;

  const link = async (target: DeployDiscoveredTarget) => {
    setBusy(true);
    setError(null);
    const result = await linkExisting({
      environmentId,
      input: { projectId, accountId: target.accountId, targetId: target.project.id },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`Could not link the app.`);
    }
  };

  return (
    <span data-testid="deploy-existing-targets" className="block space-y-1.5">
      <span className="block text-xs text-muted-foreground">
        <T>Existing apps that look like this project:</T>
      </span>
      <span className="block space-y-1">
        {targets.map((target) => {
          const account = overview.accounts.find((candidate) => candidate.id === target.accountId);
          const provider = overview.providers.find(
            (candidate) => candidate.pluginId === target.pluginId,
          );
          return (
            <span
              key={`${target.accountId}:${target.project.id}`}
              className="flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <span className="min-w-0">
                <span className="font-medium text-foreground">{target.project.name}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  <Var>{provider?.label ?? target.pluginId}</Var> (
                  <Var>{account ? deployAccountDisplayName(account) : target.accountId}</Var>) ·{" "}
                  <Var>{matchLabel(gt, target.match)}</Var>
                </span>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !canLink}
                onClick={() => void link(target)}
              >
                <LinkIcon />
                <T>Link</T>
              </Button>
            </span>
          );
        })}
      </span>
      {notice && (
        <span role="status" className="block text-xs">
          {notice}
        </span>
      )}
      {error ? (
        <span role="alert" className="block text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  );
}
