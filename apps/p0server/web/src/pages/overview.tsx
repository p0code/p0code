import { useState } from "react";

import { APPS, type AppList, type System, usePoll } from "../api";
import { Chart } from "../chart";
import { bytes, duration, percent } from "../format";
import { Button, Card, Empty, ErrorNote, PageHeader, Status, stateTone } from "../ui";

function Tile({
  label,
  value,
  detail,
  share,
}: {
  label: string;
  value: string;
  detail: string;
  share?: number | undefined;
}) {
  return (
    <Card className="p-4">
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight">{value}</div>
      {share === undefined ? null : (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-raised">
          <div
            className={`h-full rounded-full ${share > 90 ? "bg-bad" : share > 75 ? "bg-warn" : "bg-accent"}`}
            style={{ width: `${Math.min(share, 100)}%` }}
          />
        </div>
      )}
      <div className="mt-1.5 truncate text-xs text-muted">{detail}</div>
    </Card>
  );
}

export function OverviewPage() {
  const [range, setRange] = useState<"1h" | "24h">("1h");
  const system = usePoll<System>(`/api/portal/system?range=${range}`, 15000);
  const apps = usePoll<AppList>(APPS, 10000);
  const host = system.data?.host;
  const samples = system.data?.samples ?? [];
  const latest = samples.at(-1);
  const running = apps.data?.apps.filter((app) => app.state === "running").length;
  const memoryShare = latest && host?.memoryTotal ? (latest.memory / host.memoryTotal) * 100 : 0;
  const diskShare = host?.diskTotal ? (host.diskUsed / host.diskTotal) * 100 : 0;

  return (
    <>
      <PageHeader
        title={host?.hostname ?? "Overview"}
        subtitle={
          host
            ? `Up ${duration(host.uptimeSeconds)} · ${host.cores} cores · load ${host.load.map((n) => n.toFixed(2)).join("  ")}`
            : undefined
        }
      >
        {(["1h", "24h"] as const).map((value) => (
          <Button
            key={value}
            variant={range === value ? "primary" : "secondary"}
            aria-pressed={range === value}
            onClick={() => setRange(value)}
          >
            {value === "1h" ? "Last hour" : "Last day"}
          </Button>
        ))}
      </PageHeader>
      <ErrorNote message={system.error ?? apps.error} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label="CPU"
          value={latest ? percent(latest.cpu) : "–"}
          share={latest?.cpu}
          detail={host ? `${host.cores} cores` : ""}
        />
        <Tile
          label="Memory"
          value={latest ? percent(memoryShare) : "–"}
          share={memoryShare}
          detail={latest && host ? `${bytes(latest.memory)} of ${bytes(host.memoryTotal)}` : ""}
        />
        <Tile
          label="Disk"
          value={host ? percent(diskShare) : "–"}
          share={diskShare}
          detail={host ? `${bytes(host.diskUsed)} of ${bytes(host.diskTotal)}` : ""}
        />
        <Tile
          label="Apps running"
          value={apps.data ? `${running} / ${apps.data.apps.length}` : "–"}
          detail={
            apps.data?.engine.available
              ? `Docker ${apps.data.engine.version}`
              : (apps.data?.engine.message ?? "")
          }
        />
      </div>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Card title="CPU">
          <Chart
            samples={samples}
            max={100}
            format={percent}
            series={[{ label: "CPU", color: "var(--accent)", value: (s) => s.cpu }]}
          />
        </Card>
        <Card title="Memory">
          <Chart
            samples={samples}
            {...(host?.memoryTotal ? { max: host.memoryTotal } : {})}
            format={bytes}
            series={[{ label: "In use", color: "var(--accent)", value: (s) => s.memory }]}
          />
        </Card>
        <Card title="Network" className="lg:col-span-2">
          <Chart
            samples={samples}
            format={(value) => `${bytes(value)}/s`}
            series={[
              { label: "Received", color: "var(--accent)", value: (s) => s.rx },
              { label: "Sent", color: "var(--series-2)", value: (s) => s.tx },
            ]}
          />
        </Card>
      </div>
      <Card title="Apps" className="mt-3">
        {apps.data?.apps.length ? (
          <ul className="divide-y divide-line">
            {apps.data.apps.map((app) => (
              <li key={app.name}>
                <a
                  href={`#/apps/${app.name}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 hover:bg-raised"
                >
                  <span className="font-medium">{app.name}</span>
                  <Status tone={stateTone(app.state, app.health)}>{app.state}</Status>
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>{apps.data ? "No apps deployed yet." : "Loading…"}</Empty>
        )}
      </Card>
    </>
  );
}
