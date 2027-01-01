import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { ListChecksIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQueryRefreshIfShown } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { textDirection } from "~/textDirection";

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
import type { EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import {
  judgeSelectionPrompt,
  mergeOnlyBlockedReason,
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
  const label = gt`Select pull requests`;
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
        <T>Review selection</T>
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
  const [opening, setOpening] = useState<"judges" | "merge" | null>(null);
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
        : (mergeOnlyBlockedReason(entry, resolve) ??
          mergeReviewBlockedReason(detail, pins.get(key), details, resolve));
    return { key, entry, detail, pending, blocked };
  });
  const ready =
    canStartThread && rows.length > 0 && rows.every((row) => !row.pending && row.blocked === null);
  // Conflicts, failing CI and a lack of merge permission are valid reasons to request a review.
  const judgePrompt =
    canStartThread &&
    rows.length > 0 &&
    rows.every(
      ({ pending, detail, key, entry }) =>
        !pending &&
        !reads.get(key)?.failed &&
        detail?.state === "open" &&
        detail.url === entry.url &&
        detail.headSha === pins.get(key),
    )
      ? judgeSelectionPrompt(details)
      : null;

  const openDraft = async (kind: "judges" | "merge") => {
    const prompt = kind === "judges" ? judgePrompt : ready ? mergeSelectionPrompt(details) : null;
    if (prompt === null || opening || first === undefined) return;
    setOpening(kind);
    // A draft that already holds text is left alone and a fresh one opens, so an earlier
    // selection never ends up in the same message.
    const opened = await newThread(scopeProjectRef(first.environmentId, first.projectId), {
      prompt,
    }).then(
      (session) => session,
      () => null,
    );
    setOpening(null);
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
          <T>Selected pull requests</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Ask judges for recommendations or request a merge after checks pass. Review the draft
            before sending.
          </T>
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
        <Button
          size="sm"
          variant="outline"
          disabled={judgePrompt === null || opening !== null}
          onClick={() => void openDraft("judges")}
        >
          {opening === "judges" ? <Spinner size="xs" /> : null}
          <T>Draft judge review</T>
        </Button>
        <Button
          size="sm"
          disabled={!ready || opening !== null}
          onClick={() => void openDraft("merge")}
        >
          {opening === "merge" ? <Spinner size="xs" /> : null}
          <T>Draft merge</T>
        </Button>
      </DialogFooter>
    </>
  );
}
