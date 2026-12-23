import { Check, ChevronRight, ExternalLink, LoaderCircle, X } from "lucide-react";
import { useEffect, useState } from "react";

import { type Build, BUILDS, buildRunning, usePoll } from "./api";
import { buildDuration } from "./format";
import { describeBuildFailure } from "./troubleshoot";
import { Ago, Badge, CopyButton, cx, LogView, Modal, Note, Status, type Tone } from "./ui";

const STATES: Record<Build["state"], { tone: Tone; label: string }> = {
  queued: { tone: "warn", label: "Waiting for another build" },
  building: { tone: "warn", label: "Building" },
  deploying: { tone: "warn", label: "Starting" },
  ready: { tone: "good", label: "Deployed" },
  failed: { tone: "bad", label: "Failed" },
};

const STAGES: { key: Build["state"]; label: string }[] = [
  { key: "queued", label: "Queued" },
  { key: "building", label: "Building image" },
  { key: "deploying", label: "Starting & HTTPS" },
  { key: "ready", label: "Deployed" },
];

export function BuildStatus({ build }: { build: Build }) {
  if (build.httpsUnverified) return <Status tone="warn">Deployed · HTTPS unverified</Status>;
  const state = STATES[build.state] ?? { tone: "idle", label: build.state };
  return <Status tone={state.tone}>{state.label}</Status>;
}

export const fromLastDay = (build: Build) => Date.now() - Date.parse(build.at) < 86_400_000;

/** The first sentence of a failure, which is the part worth reading in a list. */
export const headline = (error: string) =>
  error
    .split("\n")[0]!
    .replace(/:$/, "")
    .replace(/(\.)\s.*$/, "$1");

/** Recent builds; each opens its output. `showName` for lists that mix apps. */
export function BuildList({ builds, showName }: { builds: Build[]; showName?: boolean }) {
  const [open, setOpen] = useState<Build>();
  // Taken from the live list, so an open dialog follows a running build; the snapshot keeps it
  // open once the build drops out of a filtered or truncated list.
  const opened = open && (builds.find((build) => build.image === open.image) ?? open);
  return (
    <>
      <ul className="divide-y divide-line">
        {builds.map((build) => {
          const duration = buildDuration(build, false);
          return (
            <li key={build.image}>
              <button
                type="button"
                onClick={() => setOpen(build)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-raised"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {showName ? <span className="font-medium">{build.name}</span> : null}
                    <BuildStatus build={build} />
                    <span className="text-muted">
                      <Ago at={build.at} />
                      {duration ? ` · took ${duration}` : null}
                    </span>
                  </div>
                  {build.state === "failed" && build.error ? (
                    <p className="mt-1 truncate text-[13px] text-bad">{headline(build.error)}</p>
                  ) : null}
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted">
                  {buildRunning(build) ? "Live output" : "Output"}
                  <ChevronRight className="size-4" />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {opened ? (
        <BuildDialog build={opened} showAppLink={showName} onClose={() => setOpen(undefined)} />
      ) : null}
    </>
  );
}

const stamp = (build: Build) => Date.parse(build.updatedAt ?? build.at) || 0;

function BuildProgress({ build }: { build: Build }) {
  const { state, failedStage } = build;
  const activeIndex = STAGES.findIndex(
    (stage) => stage.key === (state === "failed" ? failedStage : state),
  );
  if (activeIndex < 0) return null;
  return (
    <ol
      aria-label="Build progress"
      className="mb-3 grid grid-cols-2 gap-2 rounded-lg border border-line bg-raised/50 p-2.5 sm:grid-cols-4"
    >
      {STAGES.map((stage, index) => {
        const done = state === "ready" || activeIndex > index;
        const active = activeIndex === index && buildRunning(build);
        const failed = state === "failed" && index === activeIndex;
        return (
          <li key={stage.key} className="flex items-center gap-2 text-xs">
            <span
              className={cx(
                "grid size-5 shrink-0 place-items-center rounded-full border",
                done && "border-good/30 bg-good/15 text-good",
                active && "border-warn/40 bg-warn/15 text-warn",
                failed && "border-bad/30 bg-bad/15 text-bad",
                !done && !active && !failed && "border-line bg-panel text-muted",
              )}
            >
              {done ? (
                <Check className="size-3" />
              ) : active ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : failed ? (
                <X className="size-3" />
              ) : (
                index + 1
              )}
            </span>
            <span className={cx(done || active ? "font-medium text-ink" : "text-muted")}>
              {failed ? stage.label + " failed" : stage.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Lists carry no output; the open build's log comes from `?image=`, polled while it runs. */
export function BuildDialog({
  build: listed,
  showAppLink,
  onClose,
}: {
  build: Build;
  showAppLink?: boolean | undefined;
  onClose: () => void;
}) {
  // Every 2s while it runs; a finished build is re-read now and then in case it was retried.
  const full = usePoll<Build>(
    `${BUILDS}?image=${encodeURIComponent(listed.image)}`,
    30_000,
    buildRunning,
  );
  // The list and this build's own answer are polled separately; take whichever is newer, since
  // the build may have dropped out of the list. Only this answer carries output.
  const detail = full.data;
  const build = detail
    ? stamp(detail) >= stamp(listed)
      ? detail
      : { ...listed, output: detail.output, truncated: detail.truncated ?? false }
    : listed;

  const running = buildRunning(build);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const elapsed = buildDuration(build, running, now);
  const failureHint =
    build.state === "failed" && build.error ? describeBuildFailure(build.error) : undefined;

  return (
    <Modal title={`Build of ${build.name}`} onClose={onClose} wide>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <BuildStatus build={build} />
        <span className="text-muted">
          Started <Ago at={build.at} />
          {elapsed ? (running ? ` · running ${elapsed}` : ` · took ${elapsed}`) : null}
        </span>
        {build.url && build.state === "ready" ? (
          <a
            href={build.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-accent hover:underline"
          >
            {build.url.replace(/^https?:\/\//, "")}
            <ExternalLink className="size-3" />
          </a>
        ) : null}
        {showAppLink && build.state === "ready" ? (
          <a
            href={`#/apps/${encodeURIComponent(build.name)}`}
            onClick={onClose}
            className="text-accent hover:underline"
          >
            Manage app
          </a>
        ) : null}
        <Badge className="font-mono">{build.image.replace(/^p0s-build\//, "")}</Badge>
      </div>
      <BuildProgress build={build} />
      {build.httpsUnverified ? (
        <Note tone="warn" title="HTTPS was not verified at deploy time">
          The container started. Check the link, DNS records and certificate in Sites before
          redeploying. If the address returns a server error, check the app logs.
        </Note>
      ) : null}
      {build.state === "deploying" ? (
        <Note tone="info" title="Starting container and checking HTTPS">
          The image built successfully. p0server is now starting the container, waiting for it to
          answer HTTP, and verifying Caddy's TLS certificate.
        </Note>
      ) : null}
      {build.state === "failed" && build.error ? (
        <Note
          title="Why it failed"
          action={
            <CopyButton
              text={[
                `Build of ${build.name} failed`,
                build.error,
                build.output ? `\nBuild output:\n${build.output}` : "",
              ]
                .filter(Boolean)
                .join("\n")}
              label="Copy failure"
              showLabel
            />
          }
        >
          <pre className="max-h-40 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-ink">
            {build.error}
          </pre>
          {failureHint ? <p className="mt-2 text-xs text-muted">{failureHint}</p> : null}
        </Note>
      ) : null}
      <LogView
        title="Build output"
        error={full.error}
        lines={
          full.data ? (build.output ? build.output.replace(/\n$/, "").split("\n") : []) : undefined
        }
        truncated={build.truncated ?? false}
        empty={running ? "Waiting for build output…" : "This build left no output."}
        height="h-[26rem] max-h-[55vh]"
        downloadName={`${build.name}-build.log`}
      />
    </Modal>
  );
}
