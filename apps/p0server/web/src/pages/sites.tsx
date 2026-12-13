import { ExternalLink, Globe } from "lucide-react";

import { type Site, usePoll } from "../api";
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Loading,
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
  const { data, error } = usePoll<Site[]>("/api/portal/sites", 60000);
  return (
    <>
      <PageHeader
        title="Sites and domains"
        subtitle="Every name Caddy serves on this server, and the certificate it presents."
      />
      <ErrorNote message={error} />
      <Card>
        {data?.length ? (
          <ul className="divide-y divide-line">
            <li
              aria-hidden="true"
              className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,1.3fr)] gap-4 px-4 py-2 text-xs font-medium text-muted md:grid"
            >
              <span>Domain</span>
              <span>Managed by</span>
              <span>Serves</span>
              <span>Certificate</span>
            </li>
            {data.map((site) => {
              const cert = certificate(site);
              return (
                <li
                  key={site.host}
                  className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_minmax(0,1.3fr)] md:items-start"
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
                      <a href={`#/apps/${site.owner}`} className="text-accent hover:underline">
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
                    {site.certificate?.message ? (
                      <div className="truncate text-xs text-muted">{site.certificate.message}</div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : data ? (
          <Empty icon={Globe} title="No named sites">
            Caddy doesn't serve any names yet. Set a base domain with{" "}
            <code className="font-mono text-xs">p0s config set base-domain</code>.
          </Empty>
        ) : error ? null : (
          <Loading>Checking certificates…</Loading>
        )}
      </Card>
    </>
  );
}
