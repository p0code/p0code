import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural, select, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ListChecksIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQueryRefreshIfShown } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { textDirection } from "~/textDirection";

import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { changeRequestTermKind } from "./changeRequestTerm";
import type { EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import {
  mergeReviewBlockedReason,
  mergeSelectionPrompt,
  pinMergeHeads,
  toggleMergeSelection,
  type PullRequestMergeRead,
  type PullRequestMergeSelection,
} from "./pullRequestMergeSelection.logic";
import { summarizePullRequestChecks } from "./pullRequestPresentation";
import { pullRequestPanelReference } from "./usePullRequestDetail";

// The same read the detail panel shows, so the head handed over is the one on screen there.
const mergeDetailAtom = (entry: EnvironmentPullRequestEntry) =>
  pullRequestEnvironment.detail({
    environmentId: entry.environmentId,
    input: {
      ...pullRequestPanelReference({ ...entry, host: entry.host.toLowerCase() }),
      allowStale: false,
    },
  });

function useMergeReads(
  selection: PullRequestMergeSelection,
): ReadonlyMap<string, PullRequestMergeRead> {
  return useAtomValue(
    Atom.make(
      (get) =>
        new Map(
          [...selection].map(([key, entry]) => {
            const result = get(mergeDetailAtom(entry));
            return [
              key,
              {
                detail: AsyncResult.getOrElse(result, () => null),
                pending: result.waiting || result._tag === "Initial",
                failed: result._tag === "Failure",
              },
            ] as const;
          }),
        ),
    ),
  );
}

export function PullRequestMergeSelectToggle({
  selecting,
  onToggle,
}: {
  selecting: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const label = gt`Select pull requests to merge`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon"
          variant={selecting ? "secondary" : "outline"}
          aria-label={label}
          aria-pressed={selecting}
          onClick={onToggle}
        />
      }
      label={label}
    >
      <ListChecksIcon aria-hidden className="size-4" />
    </SharedTooltipTrigger>
  );
}

export function PullRequestMergeSelectionBar({
  selection,
  onChange,
  onClose,
  onPreview,
}: {
  selection: PullRequestMergeSelection;
  onChange: (selection: PullRequestMergeSelection) => void;
  onClose: () => void;
  onPreview: (entry: EnvironmentPullRequestEntry) => void;
}) {
  const gt = useGT();
  const reads = useMergeReads(selection);
  const refresh = useEnvironmentQueryRefreshIfShown();
  const [reviewing, setReviewing] = useState(false);
  const [pins, setPins] = useState<ReadonlyMap<string, string>>(() => new Map());
  const nextPins = pinMergeHeads(pins, reads);
  if (nextPins !== pins) setPins(nextPins);
  if (reviewing && selection.size === 0) setReviewing(false);
  const count = selection.size;
  return (
    <div
      role="group"
      aria-label={gt`Selected pull requests`}
      className="sticky bottom-4 z-10 mt-auto flex items-center gap-2 self-center rounded-lg border bg-popover py-1.5 pr-1.5 pl-3 text-popover-foreground text-sm shadow-lg"
    >
      <span role="status" className="mr-2 whitespace-nowrap tabular-nums">
        {gt`${{ count }} selected`}
      </span>
      <Button
        size="sm"
        disabled={count === 0}
        onClick={() => {
          for (const entry of selection.values()) refresh(mergeDetailAtom(entry));
          setReviewing(true);
        }}
      >
        <T>Review merge</T>
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={gt`Cancel selection`} onClick={onClose}>
        <XIcon aria-hidden className="size-4" />
      </Button>
      <Dialog open={reviewing} onOpenChange={setReviewing}>
        <DialogPopup className="max-w-xl">
          <MergeReview
            selection={selection}
            reads={reads}
            pins={nextPins}
            onRemove={(entry) => onChange(toggleMergeSelection(selection, entry))}
            onPreview={(entry) => {
              setReviewing(false);
              onPreview(entry);
            }}
          />
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function MergeReview({
  selection,
  reads,
  pins,
  onRemove,
  onPreview,
}: {
  selection: PullRequestMergeSelection;
  reads: ReadonlyMap<string, PullRequestMergeRead>;
  pins: ReadonlyMap<string, string>;
  onRemove: (entry: EnvironmentPullRequestEntry) => void;
  onPreview: (entry: EnvironmentPullRequestEntry) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const newThread = useNewThreadHandler();
  const [opening, setOpening] = useState(false);
  const first = selection.values().next().value;
  const canStartThread = useEnvironmentScope(
    first?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const details = [...reads.values()].flatMap(({ detail }) => (detail === null ? [] : [detail]));
  const rows = [...selection].map(([key, entry]) => {
    const read = reads.get(key);
    const detail = read?.detail ?? null;
    const pending = read === undefined || read.pending;
    const blocked = pending
      ? null
      : read.failed || detail === null
        ? gt`Could not be read`
        : mergeReviewBlockedReason(detail, pins.get(key), details, resolve);
    return { key, entry, detail, pending, blocked };
  });
  const ready =
    canStartThread && rows.length > 0 && rows.every((row) => !row.pending && row.blocked === null);
  const prompt = ready ? mergeSelectionPrompt(details) : null;
  const term = changeRequestTermKind(sourceControlClients.get(first?.provider).changeRequest);
  const count = rows.length;

  const openDraft = async () => {
    if (prompt === null || opening || first === undefined) return;
    setOpening(true);
    // A draft that already holds text is left alone and a fresh one opens, so an earlier
    // selection never ends up in the same message.
    const opened = await newThread(scopeProjectRef(first.environmentId, first.projectId), {
      prompt,
    }).then(
      (session) => session,
      () => null,
    );
    setOpening(false);
    if (opened !== null) return;
    toastManager.add({
      type: "error",
      title: m(msg("Could not open a thread")),
      description: m(msg("Try again from the project, or open a thread first.")),
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {gt`Merge ${plural(
            { count },
            {
              one: part`${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
              other: part`${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}`,
            },
          )}`}
        </DialogTitle>
        <DialogDescription>
          <T>An agent merges these once their checks pass. It starts when you send its message.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ul className="divide-y">
          {rows.map(({ key, entry, detail, pending, blocked }) => {
            const number = entry.number;
            return (
              <li key={key} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    dir={textDirection(entry.title)}
                    className="block max-w-full truncate rounded-sm text-left text-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => onPreview(entry)}
                  >
                    {detail?.title ?? entry.title}
                  </button>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
                    <span className="shrink-0 font-mono">#{number}</span>
                    <span className="min-w-0 truncate font-mono">
                      → {detail?.baseBranch ?? entry.baseBranch}
                    </span>
                    {pending ? (
                      <Spinner size="xs" aria-label={gt`Loading`} />
                    ) : (
                      <>
                        {detail === null ? null : (
                          <span className="shrink-0 font-mono">
                            {detail.headSha?.slice(0, 7) ?? gt`No commit reported`}
                          </span>
                        )}
                        <span
                          className={blocked === null ? "shrink-0" : "shrink-0 text-destructive"}
                        >
                          {blocked ?? summarizePullRequestChecks(detail?.checks ?? [], resolve)}
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Remove #${{ number }}`}
                  onClick={() => onRemove(entry)}
                >
                  <XIcon aria-hidden className="size-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      </DialogPanel>
      <DialogFooter>
        {/* A changed selection must never show a previous copy's success. */}
        <CopyMergeMessage key={prompt} prompt={prompt} opening={opening} />
        <Button size="sm" disabled={!ready || opening} onClick={() => void openDraft()}>
          {opening ? <Spinner size="xs" /> : null}
          <T>Open agent draft</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function CopyMergeMessage({ prompt, opening }: { prompt: string | null; opening: boolean }) {
  const gt = useGT();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
    onError: (error) => showAnchoredCopyErrorToast(ref, error),
  });
  return (
    <Button
      ref={ref}
      size="sm"
      variant="outline"
      disabled={prompt === null || opening}
      onClick={() => {
        if (prompt !== null) copyToClipboard(prompt);
      }}
    >
      {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      <span aria-live="polite">{isCopied ? gt`Copied` : gt`Copy message`}</span>
    </Button>
  );
}
