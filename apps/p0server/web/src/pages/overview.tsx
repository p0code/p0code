import { useState } from "react";

import {
  APPS,
  type AppList,
  buildRunning,
  type Session,
  type System,
  useBuilds,
  usePoll,
} from "../api";
import { BuildList, fromLastDay } from "../builds";
import { Chart } from "../chart";
import { BASE_DOMAIN_COMMAND, ConnectSteps } from "../connect";
import { bytes, duration, percent } from "../format";
import {
  appState,
  Button,
  Card,
  CopyField,
  ErrorNote,
  Loading,
  Note,
  PageHeader,
  usePageTitle,
} from "../ui";
import { AppRows } from "./apps";

function Tile({
  label,
  value,
  detail,
  share,
  warning,
}: {
  label: string;
  value: string;
  detail: string;
  share?: number | undefined;
  warning?: string | undefined;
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
      {warning ? <div className="mt-1 text-xs text-bad">{warning}</div> : null}
    </Card>
  );
}

export function OverviewPage({ session }: { session: Session }) {
  usePageTitle("Overview");
  const [range, setRange] = useState<"1h" | "24h">("1h");
  const system = usePoll<System>(`/api/portal/system?range=${range}`, 15000);
  const apps = usePoll<AppList>(APPS, 10000);
  const host = system.data?.host;
  const samples = system.data?.samples ?? [];
  const latest = samples.at(-1);
  const { builds } = useBuilds();
  const running = apps.data?.apps.filter((app) => app.state === "running").length;
  const activeBuilds = (builds ?? []).filter(buildRunning);
  const troubled =
    apps.data?.apps.filter((app) => {
      const tone = appState(app).tone;
      return tone === "bad" || (tone === "warn" && app.restartCount > 0);
    }) ?? [];
  // Builds from the last day that failed after whatever their app now runs.
  const pending = (builds ?? []).filter((build) => {
    if (build.state !== "failed" || !fromLastDay(build)) return false;
    const app = apps.data?.apps.find((a) => a.name === build.name);
    return !app || Date.parse(build.at) > Date.parse(app.deployedAt);
  });
  const firstRun = apps.data && apps.data.apps.length === 0 && !builds?.length;
  const engineDown = apps.data && !apps.data.engine.available;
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
      <ErrorNote
        message={system.error ?? apps.error}
        onRetry={() => {
          system.reload();
          apps.reload();
        }}
      />
      {engineDown ? (
        <Note title="Docker isn't available">
          <p>{apps.data?.engine.message ?? "p0server can't reach Docker on this machine."}</p>
          <p className="mt-1 text-xs">
            Check the Docker service on the server (
            <code className="font-mono text-ink">systemctl status docker</code>).
          </p>
        </Note>
      ) : null}
      {!session.baseDomain && !firstRun ? (
        <Note tone="warn" title="No base domain configured">
          <p className="mb-2">
            Apps can't get public HTTPS addresses until a base domain is set on the server.
          </p>
          <CopyField value={BASE_DOMAIN_COMMAND} label="Copy base-domain command" />
        </Note>
      ) : null}
      {activeBuilds.length ? (
        <Card title="Deploying now" className="mb-4 border-accent/35">
          <BuildList builds={activeBuilds} showName />
        </Card>
      ) : null}
      {firstRun ? (
        <Card title="Next: connect p0code and deploy your first app" className="mb-4">
          <div className="p-4 sm:p-5">
            <p className="mb-4 text-muted">
              p0server is running{session.baseDomain ? ` for *.${session.baseDomain}` : ""}. Link
              p0code to it and your projects deploy here, each at its own address.
            </p>
            <ConnectSteps
              baseDomain={session.baseDomain}
              engineAvailable={apps.data?.engine.available}
              engineVersion={apps.data?.engine.version}
              engineMessage={apps.data?.engine.message}
              onDeployImage={() => {
                window.location.hash = "#/apps";
              }}
            />
          </div>
        </Card>
      ) : null}
      {troubled.length || pending.length ? (
        <Card title="Needs attention" className="mb-4 border-bad/30">
          {troubled.length ? <AppRows apps={troubled} builds={builds} compact /> : null}
          {pending.length ? (
            <div className={troubled.length ? "border-t border-line" : ""}>
              <BuildList builds={pending.slice(0, 5)} showName />
            </div>
          ) : null}
        </Card>
      ) : null}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label="CPU"
          value={latest ? percent(latest.cpu) : "–"}
          share={latest?.cpu}
          detail={host ? `${host.cores} cores` : ""}
        />
        <Tile
          label="Memory"
          value={latest && host?.memoryTotal ? percent(memoryShare) : "–"}
          share={memoryShare}
          detail={
            latest && host?.memoryTotal
              ? `${bytes(latest.memory)} of ${bytes(host.memoryTotal)}`
              : "No reading yet"
          }
          warning={
            memoryShare > 90 ? "High memory pressure. Containers may be OOM killed." : undefined
          }
        />
        <Tile
          label="Disk"
          value={host ? percent(diskShare) : "–"}
          share={diskShare}
          detail={host ? `${bytes(host.diskUsed)} of ${bytes(host.diskTotal)}` : ""}
          warning={
            diskShare > 90
              ? "Almost full. Deploys will fail until space is freed (try docker system prune)."
              : undefined
          }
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
      <Card
        title="Apps"
        className="mt-3"
        action={
          <a href="#/apps" className="text-[13px] font-medium text-accent hover:underline">
            Manage apps
          </a>
        }
      >
        {apps.data?.apps.length ? (
          <AppRows apps={apps.data.apps} builds={builds} compact />
        ) : apps.data ? (
          <p className="px-4 py-6 text-center text-muted">
            {activeBuilds.length
              ? "Your first build is in progress above. The app will appear here once it starts."
              : "Nothing deployed yet. Apps you deploy from p0code appear here."}
          </p>
        ) : (
          <Loading />
        )}
      </Card>
    </>
  );
}
