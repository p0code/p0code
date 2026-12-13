import { ChevronRight, ExternalLink } from "lucide-react";
import { useState } from "react";

import { type Build, BUILDS, buildRunning, usePoll } from "./api";

import { Ago, Badge, LogView, Modal, Note, Status, type Tone } from "./ui";

const STATES: Record<Build["state"], { tone: Tone; label: string }> = {
  queued: { tone: "warn", label: "Waiting for another build" },
  building: { tone: "warn", label: "Building" },
  deploying: { tone: "warn", label: "Starting" },
  ready: { tone: "good", label: "Deployed" },
  failed: { tone: "bad", label: "Failed" },
};

export function BuildStatus({ build }: { build: Build }) {
  const state = STATES[build.state] ?? { tone: "idle", label: build.state };
  return <Status tone={state.tone}>{state.label}</Status>;
}

function took(build: Build): string | null {
  if (buildRunning(build) || !build.updatedAt) return null;
  const seconds = Math.round((Date.parse(build.updatedAt) - Date.parse(build.at)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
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
        {builds.map((build) => (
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
                    {took(build) ? ` · took ${took(build)}` : null}
                  </span>
                </div>
                {build.state === "failed" && build.error ? (
                  <p className="mt-1 truncate text-[13px] text-bad">{headline(build.error)}</p>
                ) : null}
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted">
                Output
                <ChevronRight className="size-4" />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {opened ? <BuildDialog build={opened} onClose={() => setOpen(undefined)} /> : null}
    </>
  );
}

const stamp = (build: Build) => Date.parse(build.updatedAt ?? build.at) || 0;

/** Lists carry no output; the open build's log comes from `?image=`, polled while it runs. */
function BuildDialog({ build: listed, onClose }: { build: Build; onClose: () => void }) {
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
  return (
    <Modal title={`Build of ${build.name}`} onClose={onClose} wide>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <BuildStatus build={build} />
        <span className="text-muted">
          Started <Ago at={build.at} />
          {took(build) ? `, took ${took(build)}` : null}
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
        <Badge className="font-mono">{build.image.replace(/^p0s-build\//, "")}</Badge>
      </div>
      {build.state === "failed" && build.error ? (
        <Note title="Why it failed">
          <pre className="max-h-40 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-ink">
            {build.error}
          </pre>
        </Note>
      ) : null}
      <LogView
        title="Build output"
        error={full.error}
        lines={
          full.data ? (build.output ? build.output.replace(/\n$/, "").split("\n") : []) : undefined
        }
        truncated={build.truncated ?? false}
        empty={buildRunning(build) ? "Waiting for output…" : "This build left no output."}
        height="h-[26rem] max-h-[55vh]"
      />
    </Modal>
  );
}
