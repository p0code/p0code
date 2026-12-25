import { Check, CircleAlert, Plus } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { api } from "./api";
import { Button, CopyButton, CopyField, cx, useAction } from "./ui";

export const CONNECT_COMMAND = "sudo -u p0server p0s connect";
export const BASE_DOMAIN_COMMAND = "sudo -u p0server p0s config set base-domain apps.example.com";

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent/12 text-xs font-semibold text-accent">
        {n}
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <p className="font-medium">{title}</p>
        <div className="mt-1 text-muted">{children}</div>
      </div>
    </li>
  );
}

function ReadinessRow({ ok, label, detail }: { ok: boolean; label: string; detail?: ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-xs">
      <span
        className={cx(
          "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full",
          ok ? "bg-good/15 text-good" : "bg-bad/15 text-bad",
        )}
      >
        {ok ? <Check className="size-2.5" /> : <CircleAlert className="size-3" />}
      </span>
      <div className="min-w-0 flex-1">
        <span className="font-medium text-ink">{label}</span>
        {detail ? <div className="mt-0.5 text-muted">{detail}</div> : null}
      </div>
    </div>
  );
}

function DeployPairing({ disabled }: { disabled: boolean }) {
  const { busy, run } = useAction();
  const [pair, setPair] = useState<{ link: string; expires: string }>();

  useEffect(() => {
    if (!pair) return;
    const timer = window.setTimeout(
      () => setPair(undefined),
      Date.parse(pair.expires) - Date.now(),
    );
    return () => window.clearTimeout(timer);
  }, [pair]);

  const generate = () =>
    run("pair", async () => {
      setPair(undefined);
      const result = await api<{ link: string; expires: string }>("/api/portal/deploy-pair", {});
      if (!result?.link || !(Date.parse(result.expires) > Date.now())) {
        throw new Error("No valid pairing link was returned. Try again or connect over SSH.");
      }
      setPair(result);
    });

  return (
    <div className="space-y-2">
      <p>
        Keep this link private. Anyone who uses it gets ongoing deploy access to this server. The
        link works once for up to 10 minutes. Signing out or creating another link here invalidates
        the unused link.
      </p>
      {pair ? (
        <div className="rounded-lg border border-line bg-page p-2" role="status">
          <code className="block font-mono text-xs break-all text-ink select-all">{pair.link}</code>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-1">
            <span className="text-xs">
              Expires at{" "}
              <time dateTime={pair.expires}>{new Date(pair.expires).toLocaleTimeString()}</time>
            </span>
            <CopyButton text={pair.link} label="Copy pairing link" showLabel />
          </div>
        </div>
      ) : null}
      <Button
        variant={pair ? "secondary" : "primary"}
        disabled={disabled}
        busy={busy === "pair"}
        onClick={generate}
      >
        {pair ? "Replace pairing link" : "Create pairing link"}
      </Button>
      <details>
        <summary className="cursor-pointer text-ink">Connect over SSH instead</summary>
        <p className="my-2">
          Run this on the server. Copy the connection line it prints and keep it private. It
          contains a long-lived API token.
        </p>
        <CopyField value={CONNECT_COMMAND} label="Copy command" />
      </details>
    </div>
  );
}

/** How to point p0code at this server: the step every new install needs next. */
export function ConnectSteps({
  baseDomain,
  engineAvailable,
  engineVersion,
  engineMessage,
  onDeployImage,
}: {
  baseDomain?: string | undefined;
  engineAvailable?: boolean | undefined;
  engineVersion?: string | null | undefined;
  engineMessage?: string | null | undefined;
  onDeployImage?: (() => void) | undefined;
} = {}) {
  const showReadiness = baseDomain !== undefined || engineAvailable !== undefined;
  const domainReady = Boolean(baseDomain);

  return (
    <div className="space-y-4">
      {showReadiness ? (
        <div className="space-y-2 rounded-lg border border-line bg-raised/60 p-3">
          {baseDomain !== undefined ? (
            <ReadinessRow
              ok={domainReady}
              label={domainReady ? `Domain ready (*.${baseDomain})` : "Base domain not set yet"}
              detail={
                domainReady ? (
                  "Each deployed app gets its own HTTPS subdomain."
                ) : (
                  <div className="mt-1 space-y-1.5">
                    <p>Configure a base domain on the server before connecting or deploying:</p>
                    <CopyField value={BASE_DOMAIN_COMMAND} label="Copy base-domain command" />
                  </div>
                )
              }
            />
          ) : null}
          {engineAvailable !== undefined ? (
            <ReadinessRow
              ok={engineAvailable}
              label={
                engineAvailable
                  ? `Docker ready${engineVersion ? ` (${engineVersion})` : ""}`
                  : "Docker isn't available"
              }
              detail={
                engineAvailable
                  ? undefined
                  : (engineMessage ?? "Start Docker on the server before deploying apps.")
              }
            />
          ) : null}
        </div>
      ) : null}
      <ol className="space-y-4">
        <Step n={1} title="Create a one-time pairing link">
          <DeployPairing disabled={baseDomain !== undefined && !domainReady} />
        </Step>
        <Step n={2} title="Add the server in p0code">
          Open <b className="font-medium text-ink">Settings → Deploy → Add</b>, choose{" "}
          <b className="font-medium text-ink">Your server (p0server)</b> and paste the pairing link
          or SSH connection line.
        </Step>
        <Step n={3} title="Deploy your first project">
          In any p0code thread, open the rocket menu and choose{" "}
          <b className="font-medium text-ink">Deploy to</b> this server. Live build progress appears
          right here while p0server builds your Dockerfile, waits for HTTP readiness, and provisions
          HTTPS.
        </Step>
      </ol>
      {onDeployImage ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
          <p className="text-xs text-muted">
            Want to test routing and HTTPS right now? Deploy a public Docker image from this panel.
          </p>
          <Button
            variant="secondary"
            disabled={engineAvailable === false || (baseDomain !== undefined && !domainReady)}
            onClick={onDeployImage}
          >
            <Plus className="size-3.5" />
            Deploy an image
          </Button>
        </div>
      ) : null}
    </div>
  );
}
