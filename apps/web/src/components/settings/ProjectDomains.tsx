import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";

import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

function CopyDnsValue({ value }: { readonly value: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(value),
    onError: (error) =>
      toastManager.add({ type: "error", title: gt`Could not copy`, description: error.message }),
  });
  const label = gt`Copy ${{ label: value }}`;
  const Icon = isCopied ? CheckIcon : CopyIcon;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="shrink-0 align-middle"
          aria-label={label}
          onClick={() => copyToClipboard(value, undefined)}
        >
          <Icon className="size-3.5" aria-hidden />
        </Button>
      }
    />
  );
}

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
  const recheck = (
    <Button variant="ghost" size="xs" disabled={query.isPending} onClick={query.refresh}>
      {query.isPending ? <T>Checking…</T> : <T>Check domains</T>}
    </Button>
  );
  if (query.error)
    return (
      <div role="alert" className="text-xs text-destructive">
        {query.error} {recheck}
      </div>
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
          <div className="flex min-w-0 items-center gap-1">
            <a
              href={generated.url}
              className="inline-flex max-w-full items-center gap-1 break-all font-mono underline"
              target="_blank"
              rel="noreferrer"
            >
              {generated.name}
              <ExternalLinkIcon className="size-3 shrink-0" />
            </a>
            <CopyDnsValue value={generated.name} />
          </div>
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
          {recheck}
        </div>
        {custom.map((d) => (
          <div key={d.name} className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-2">
              <div className="flex min-w-0 items-center gap-1">
                <a
                  href={d.url ?? "https://" + d.name}
                  target="_blank"
                  rel="noreferrer"
                  className="block break-all font-mono underline"
                >
                  {d.name}
                </a>
                <CopyDnsValue value={d.name} />
              </div>
              {d.verified === undefined ? null : d.verified ? (
                <span className="text-success">
                  <T context="domain DNS and HTTPS status">Working</T>
                </span>
              ) : (
                <span className="text-warning">
                  <T>Not ready</T>
                </span>
              )}
            </div>
            {d.message ? <p className="wrap-anywhere text-muted-foreground">{d.message}</p> : null}
          </div>
        ))}
        {generated?.cnameTarget ? (
          <p className="text-muted-foreground">
            <T>
              Add the hostname in p0server, then point its DNS CNAME to{" "}
              <code className="select-all break-all">
                <Var>{generated.cnameTarget}</Var>
              </code>
              .
            </T>{" "}
            <CopyDnsValue value={generated.cnameTarget} />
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
          <div
            key={JSON.stringify([domain.name, domain.url])}
            className="flex min-w-0 items-center gap-1 rounded-md bg-muted ps-2 pe-1"
          >
            <a
              href={domain.url ?? `https://${domain.name}`}
              target="_blank"
              rel="noreferrer"
              className="break-all py-1 font-mono text-xs hover:underline"
            >
              {domain.name}
              {domain.verified === false ? " ⚠" : ""}
            </a>
            <CopyDnsValue value={domain.name} />
          </div>
        ))}
      </div>
    </details>
  );
}
