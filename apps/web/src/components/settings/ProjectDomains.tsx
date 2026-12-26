import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";

export function ProjectDomains({
  environmentId,
  projectId,
  threadId,
  showEmpty = false,
}: {
  readonly showEmpty?: boolean;
  readonly threadId?: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const query = useEnvironmentQuery(
    deployEnvironment.domains({
      environmentId,
      input: { projectId, ...(threadId ? { threadId } : {}) },
    }),
  );
  const domains = query.data ?? [];
  if (query.error)
    return (
      <p role="alert" className="text-xs text-destructive">
        {query.error}
      </p>
    );
  if (domains.length === 0)
    return showEmpty ? (
      <p role="status" className="text-sm text-muted-foreground">
        {query.isPending ? (
          <T>Loading…</T>
        ) : (
          <T>No domains returned. Check the app and base domain in p0server.</T>
        )}
      </p>
    ) : null;
  const generated = domains.find((d) => d.kind === "generated");
  const settingsUrl = domains.find((domain) => domain.settingsUrl)?.settingsUrl;
  if (generated || settingsUrl) {
    const custom = domains.filter((d) => d.kind === "custom");
    return (
      <div className="min-w-0 space-y-2 text-xs">
        {generated ? (
          <a
            href={generated.url}
            className="inline-flex max-w-full items-center gap-1 break-all font-mono underline"
            target="_blank"
            rel="noreferrer"
          >
            {generated.name}
            <ExternalLinkIcon className="size-3 shrink-0" />
          </a>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-medium">
            <T>Custom domains</T> ({custom.length})
          </span>
          {settingsUrl ? (
            <a
              href={settingsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-primary underline"
            >
              <T>Manage in p0server</T>
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
          <Button variant="ghost" size="xs" onClick={() => query.refresh()}>
            <T>Refresh</T>
          </Button>
        </div>
        {custom.map((d) => (
          <a
            key={d.name}
            href={d.url ?? "https://" + d.name}
            target="_blank"
            rel="noreferrer"
            className="block break-all font-mono underline"
          >
            {d.name}
          </a>
        ))}
        {generated?.cnameTarget ? (
          <p className="text-muted-foreground">
            <T>
              Add the hostname in p0server, then point its DNS CNAME to{" "}
              <code className="select-all break-all">
                <Var>{generated.cnameTarget}</Var>
              </code>
              .
            </T>
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer w-fit hover:text-foreground">
        <T>Domains</T> ({domains.length})
      </summary>
      <div className="mt-2 flex flex-wrap gap-2">
        {domains.map((domain) => (
          <a
            key={JSON.stringify([domain.name, domain.url])}
            href={domain.url ?? `https://${domain.name}`}
            target="_blank"
            rel="noreferrer"
            className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs hover:underline"
          >
            {domain.name}
            {domain.verified === false ? " ⚠" : ""}
          </a>
        ))}
      </div>
    </details>
  );
}
