import { ExternalLink, Globe, RefreshCw } from "lucide-react";

import { type Site, usePoll } from "../api";
import { BASE_DOMAIN_COMMAND } from "../connect";
import { describeCertificateProblem } from "../troubleshoot";
import {
  Badge,
  Button,
  Card,
  CopyField,
  cx,
  Empty,
  ErrorNote,
  Loading,
  Note,
  PageHeader,
  Status,
  type Tone,
  usePageTitle,
} from "../ui";

function certificate(site: Site): { tone: Tone; text: string } {
  if (!site.https) return { tone: "warn", text: "HTTP only" };
  if (!site.certificate) return { tone: "idle", text: "Wildcard, not checked" };
  const { valid, expires, issuer } = site.certificate;
  if (!valid || !expires) return { tone: "bad", text: "No valid certificate" };
  const days = Math.floor((Date.parse(expires) - Date.now()) / 86_400_000);
  const left = days < 1 ? "expires today" : days === 1 ? "1 day left" : `${days} days left`;
  return { tone: days < 14 ? "warn" : "good", text: `${issuer || "Valid"}, ${left}` };
}

export function SitesPage() {
  usePageTitle("Sites");
  const { data, error, fetching, reload } = usePoll<Site[]>("/api/portal/sites", 60000);
  const certIssues =
    data?.filter((site) => {
      const state = certificate(site);
      return state.tone === "bad";
    }) ?? [];

  return (
    <>
      <PageHeader
        title="Sites and domains"
        subtitle="Every name Caddy serves on this server, and the certificate it presents."
      >
        <Button onClick={reload} disabled={fetching}>
          <RefreshCw className={cx("size-3.5", fetching && "animate-spin")} />
          Recheck certificates
        </Button>
      </PageHeader>
      <ErrorNote message={error} onRetry={reload} />
      {certIssues.length ? (
        <Note
          tone="warn"
          title={`${certIssues.length === 1 ? "1 site is" : `${certIssues.length} sites are`} missing a valid HTTPS certificate`}
        >
          <p>
            Caddy requests Let's Encrypt certificates automatically when a domain is first
            configured. If a certificate fails, confirm:
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
            <li>
              Your DNS <code className="font-mono text-ink">A</code> /{" "}
              <code className="font-mono text-ink">AAAA</code> record (or wildcard{" "}
              <code className="font-mono text-ink">*.base-domain</code>) points to this server's
              public IP.
            </li>
            <li>Ports 80 and 443 are open in your firewall / cloud security group.</li>
            <li>Wait 15–30 seconds after DNS propagates, then click “Recheck certificates”.</li>
          </ul>
        </Note>
      ) : null}
      <Card>
        {data?.length ? (
          <ul className="divide-y divide-line">
            <li
              aria-hidden="true"
              className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,1.5fr)] gap-4 px-4 py-2 text-xs font-medium text-muted md:grid"
            >
              <span>Domain</span>
              <span>Managed by</span>
              <span>Serves</span>
              <span>Certificate</span>
            </li>
            {data.map((site) => {
              const cert = certificate(site);
              const guidance = site.certificate?.message
                ? describeCertificateProblem(site.certificate.message)
                : undefined;
              return (
                <li
                  key={site.host}
                  className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,1.5fr)] md:items-start"
                >
                  <div className="min-w-0">
                    {site.host.includes("*") ? (
                      <span className="font-medium">{site.host}</span>
                    ) : (
                      <a
                        href={`${site.https ? "https" : "http"}://${site.host}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex max-w-full items-center gap-1 font-medium hover:underline"
                      >
                        <span className="truncate">{site.host}</span>
                        <ExternalLink className="size-3 shrink-0 text-muted" />
                      </a>
                    )}
                  </div>
                  <div className="max-md:text-xs">
                    {site.owner === "portal" ? (
                      <Badge>This panel</Badge>
                    ) : site.owner ? (
                      <a
                        href={`#/apps/${encodeURIComponent(site.owner)}`}
                        className="text-accent hover:underline"
                      >
                        App {site.owner}
                      </a>
                    ) : (
                      <span className="text-muted">Your Caddyfile</span>
                    )}
                  </div>
                  <div className="min-w-0 text-muted max-md:text-xs">
                    {site.serves.length
                      ? site.serves.map((line) => (
                          <div key={line} className="truncate">
                            {line}
                          </div>
                        ))
                      : "–"}
                  </div>
                  <div className="min-w-0">
                    <Status tone={cert.tone}>{cert.text}</Status>
                    {guidance ? <p className="mt-1 text-xs text-muted">{guidance}</p> : null}
                    {site.certificate?.message ? (
                      <p className="mt-0.5 font-mono text-[11px] break-words text-muted/85">
                        {site.certificate.message}
                      </p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : data ? (
          <Empty icon={Globe} title="No named sites">
            <p className="mb-3">
              Caddy doesn't serve any names yet. Set a base domain on the server to publish apps
              with automatic HTTPS:
            </p>
            <CopyField value={BASE_DOMAIN_COMMAND} label="Copy base-domain command" />
          </Empty>
        ) : error ? null : (
          <Loading>Checking certificates…</Loading>
        )}
      </Card>
    </>
  );
}
