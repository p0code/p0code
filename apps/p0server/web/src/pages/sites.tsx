import { ExternalLink } from "lucide-react";

import { type Site, usePoll } from "../api";
import { Badge, Card, Empty, ErrorNote, PageHeader, Status, Table, type Tone } from "../ui";

function certificate(site: Site): { tone: Tone; text: string } {
  if (!site.https) return { tone: "warn", text: "HTTP only" };
  if (!site.certificate) return { tone: "idle", text: "Wildcard, not checked" };
  const { valid, expires, issuer } = site.certificate;
  if (!valid || !expires) return { tone: "bad", text: "No valid certificate" };
  const days = Math.floor((Date.parse(expires) - Date.now()) / 86_400_000);
  return { tone: days < 14 ? "warn" : "good", text: `${days} days left · ${issuer}` };
}

export function SitesPage() {
  const { data, error } = usePoll<Site[]>("/api/portal/sites", 60000);
  return (
    <>
      <PageHeader
        title="Sites and domains"
        subtitle="Every name Caddy serves. Sites you configured yourself are read only."
      />
      <ErrorNote message={error} />
      <Card>
        {data?.length ? (
          <Table head={["Domain", "Managed by", "Serves", "Certificate"]}>
            {data.map((site) => {
              const cert = certificate(site);
              return (
                <tr key={site.host}>
                  <td className="whitespace-nowrap">
                    {site.host.includes("*") ? (
                      <span className="font-medium">{site.host}</span>
                    ) : (
                      <a
                        href={`${site.https ? "https" : "http"}://${site.host}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium hover:underline"
                      >
                        {site.host}
                        <ExternalLink className="size-3 text-muted" />
                      </a>
                    )}
                  </td>
                  <td>
                    {site.owner === "portal" ? (
                      <Badge>This panel</Badge>
                    ) : site.owner ? (
                      <a href={`#/apps/${site.owner}`} className="text-accent hover:underline">
                        {site.owner}
                      </a>
                    ) : (
                      <span className="text-muted">Caddyfile</span>
                    )}
                  </td>
                  <td className="max-w-72 text-muted">
                    {site.serves.length
                      ? site.serves.map((line) => (
                          <div key={line} className="truncate">
                            {line}
                          </div>
                        ))
                      : "–"}
                  </td>
                  <td>
                    <Status tone={cert.tone}>{cert.text}</Status>
                    {site.certificate?.message ? (
                      <div className="max-w-72 truncate text-xs text-muted">
                        {site.certificate.message}
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <Empty>{data ? "Caddy serves no named sites." : "Checking certificates…"}</Empty>
        )}
      </Card>
    </>
  );
}
