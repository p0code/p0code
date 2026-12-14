import { Link } from "@tanstack/react-router";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { CheckIcon, CircleIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useProfileHiddenEnvironmentIds } from "../../state/entities";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTitle } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { composerDraftContentChanged } from "./composerSend.logic";
import { composerFloatingLayerProps } from "./composerEventScope";
import { recordedBoxLaunchRejection } from "./sendComposerToBox.logic";
import {
  newBoxLaunchAttempt,
  sendComposerToBox,
  type BoxLaunchAttempt,
  type ComposerBoxesInput,
} from "./sendComposerToBox";

type BoxResult =
  | { readonly status: "sending" }
  | { readonly status: "opened"; readonly value: Awaited<ReturnType<typeof sendComposerToBox>> }
  | { readonly status: "failed"; readonly error: string };

// Attempts whose launch may have reached the server survive this control
// unmounting (thread switch, opening a result), so a retry reuses their ids
// instead of creating a duplicate thread. Successful launches drop theirs.
const uncertainBoxAttempts = new Map<string, BoxLaunchAttempt>();

// Batch + results per draft target, so a partial failure stays visible and
// retryable when this control remounts (surface switch, pending question).
interface BoxSendState {
  readonly batch: BoxBatch | null;
  readonly results: ReadonlyMap<EnvironmentId, BoxResult>;
  readonly selected: ReadonlySet<EnvironmentId>;
}
const noResults: ReadonlyMap<EnvironmentId, BoxResult> = new Map();
const boxSendStates = new Map<string, BoxSendState>();
const boxSendListeners = new Set<() => void>();

function subscribeBoxSendStates(listener: () => void) {
  boxSendListeners.add(listener);
  return () => {
    boxSendListeners.delete(listener);
  };
}

function isSendingResults(results: ReadonlyMap<EnvironmentId, BoxResult>) {
  return [...results.values()].some((result) => result.status === "sending");
}

function setBoxSendState(key: string, state: BoxSendState | null) {
  boxSendStates.delete(key);
  if (state && (state.batch !== null || state.results.size > 0)) boxSendStates.set(key, state);
  for (const [oldKey, old] of boxSendStates) {
    if (boxSendStates.size <= 8) break;
    if (isSendingResults(old.results)) continue;
    old.batch?.evictAttempts();
    old.batch?.release();
    boxSendStates.delete(oldKey);
  }
  for (const listener of boxSendListeners) listener();
}

function dropBoxBatch(key: string) {
  const batch = boxSendStates.get(key)?.batch;
  batch?.evictAttempts();
  batch?.release();
  setBoxSendState(key, null);
}

function boxBatchKey(input: ComposerBoxesInput, draft: ComposerThreadDraftState): string {
  const raw = [
    composerTargetKey(input.draftTarget),
    draft.prompt,
    draft.images
      .map(
        (image) => `${image.id}:${image.file.name}:${image.file.size}:${image.file.lastModified}`,
      )
      .join(","),
    draft.files.map((file) => file.id).join(","),
    draft.persistedAttachments.map((attachment) => attachment.id).join(","),
    draft.terminalContexts.map((context) => context.id).join(","),
    draft.threadContexts.map((context) => context.contextId).join(","),
    draft.environmentContexts.map((context) => context.contextId).join(","),
    JSON.stringify(draft.previewAnnotations),
    JSON.stringify(draft.reviewComments),
    draft.replyTo?.contextId ?? "",
  ].join("\u0000");
  let hash = 0x811c9dc5;
  for (let index = 0; index < raw.length; index++) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

class BoxBatch {
  input: ComposerBoxesInput;
  readonly draft: ComposerThreadDraftState;
  private readonly key: string;
  private readonly attempts = new Map<EnvironmentId, BoxLaunchAttempt>();
  private readonly succeeded = new Set<EnvironmentId>();
  private cleared = false;
  private released = false;
  // The next draft clear is this batch's own; any later clear means the user
  // sent or deleted newer content, so a retry must not resurrect this prompt.
  ignoreNextClear = false;
  promptAfterClear = false;

  constructor(input: ComposerBoxesInput, draft: ComposerThreadDraftState) {
    this.input = input;
    this.draft = draft;
    this.key = boxBatchKey(input, draft);
  }

  refreshInput(input: ComposerBoxesInput) {
    if (composerTargetKey(this.input.draftTarget) === composerTargetKey(input.draftTarget))
      this.input = input;
  }

  attemptFor(id: EnvironmentId, fresh = false): BoxLaunchAttempt {
    const attemptKey = `${this.key}\u0000${id}`;
    const attempt = (!fresh && uncertainBoxAttempts.get(attemptKey)) || newBoxLaunchAttempt();
    uncertainBoxAttempts.set(attemptKey, attempt);
    while (uncertainBoxAttempts.size > 64) {
      const oldest = uncertainBoxAttempts.keys().next().value;
      if (oldest === undefined) break;
      uncertainBoxAttempts.delete(oldest);
    }
    this.attempts.set(id, attempt);
    return attempt;
  }

  evictAttempts() {
    for (const id of this.attempts.keys()) uncertainBoxAttempts.delete(`${this.key}\u0000${id}`);
  }

  accept(id: EnvironmentId) {
    this.succeeded.add(id);
    uncertainBoxAttempts.delete(`${this.key}\u0000${id}`);
  }

  get isCleared() {
    return this.cleared;
  }
  markCleared() {
    this.cleared = true;
  }
  get finished() {
    return [...this.attempts.keys()].every((id) => this.succeeded.has(id));
  }

  release() {
    if (!this.cleared || this.released) return;
    const current = useComposerDraftStore.getState().getComposerDraft(this.input.draftTarget);
    const retained = new Set(
      [...(current?.images ?? []), ...(current?.files ?? [])].map((attachment) => attachment.id),
    );
    const released = [...this.draft.images, ...this.draft.files].filter(
      (attachment) => !retained.has(attachment.id),
    );
    releaseDraftAttachments(released);
    for (const previewUrl of new Set(
      released.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl.startsWith("blob:")
          ? [attachment.previewUrl]
          : [],
      ),
    ))
      URL.revokeObjectURL(previewUrl);
    this.released = true;
  }
}

export function ComposerBoxesSend({
  input,
  children,
  enabled,
  onOpenChange,
  onPendingResultsChange,
  onSendingResultsChange,
}: {
  readonly input: ComposerBoxesInput;
  readonly children: ReactNode;
  readonly enabled: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPendingResultsChange?: (pending: boolean) => void;
  readonly onSendingResultsChange?: (sending: boolean) => void;
}) {
  const gt = useGT();
  const anchor = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClick = useRef(false);
  const { onBusyChange } = input;
  const key = composerTargetKey(input.draftTarget);
  const stored = useSyncExternalStore(subscribeBoxSendStates, () => boxSendStates.get(key));
  const results = stored?.results ?? noResults;
  const [selected, setSelected] = useState<ReadonlySet<EnvironmentId>>(
    () => stored?.selected ?? new Set([input.environmentId]),
  );
  const draftHasContent = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(input.draftTarget)),
  );
  const prevDraftHasContent = useRef(draftHasContent);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watches the external draft store: once content typed after a box send cleared the draft is sent or deleted, the batch is dropped (or latched while still sending) so a retry cannot resurrect that prompt
  useEffect(() => {
    const wasHasContent = prevDraftHasContent.current;
    prevDraftHasContent.current = draftHasContent;
    const state = boxSendStates.get(key);
    const batch = state?.batch;
    if (!batch || wasHasContent === draftHasContent) return;
    if (draftHasContent) batch.ignoreNextClear = false;
    else if (batch.ignoreNextClear) batch.ignoreNextClear = false;
    else if (isSendingResults(state.results)) batch.promptAfterClear = true;
    else dropBoxBatch(key);
  }, [draftHasContent, key]);
  const [open, setOpen] = useState(false);
  const { environments } = useEnvironments();
  const hiddenEnvironments = useProfileHiddenEnvironmentIds();
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const linked = useLinkedEnvironments(open ? input.environmentId : null);
  const boxes = new Map(
    environments
      .filter(
        (environment) =>
          environment.environmentId === input.environmentId ||
          !hiddenEnvironments.has(environment.environmentId),
      )
      .map((environment) => [
        environment.environmentId,
        {
          id: environment.environmentId,
          label: environment.label,
          online: environment.connection.phase === "connected",
          reason:
            environment.connection.phase !== "connected"
              ? gt`Environment disconnected`
              : !permitted.has(environment.environmentId)
                ? gt`This connection cannot change threads or projects.`
                : null,
        },
      ]),
  );
  for (const [id, label] of linked) {
    if (!boxes.has(id) && !hiddenEnvironments.has(id))
      boxes.set(id, {
        id,
        label,
        online: false,
        reason: gt`Connect to this box in Settings first.`,
      });
  }
  const busy = isSendingResults(results);
  const hasFailedResults = [...results.values()].some((result) => result.status === "failed");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors this thread's stored box-send state to the composer, which keeps the wrapping action mounted and blocks ordinary sends while boxes are sending
  useEffect(() => {
    onPendingResultsChange?.(hasFailedResults);
    onSendingResultsChange?.(busy);
    onBusyChange(busy);
  }, [busy, hasFailedResults, onBusyChange, onPendingResultsChange, onSendingResultsChange]);
  const eligible = [...boxes.values()].filter((box) => box.reason === null);
  const stopTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispose the physical timer and release the composer's flags when this control unmounts; the batch stays in the store for a remount
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      onBusyChange(false);
      onOpenChange(false);
      onPendingResultsChange?.(false);
      onSendingResultsChange?.(false);
    },
    [onBusyChange, onOpenChange, onPendingResultsChange, onSendingResultsChange],
  );
  const close = () => {
    suppressClick.current = false;
    setOpen(false);
    onOpenChange(false);
  };
  const show = () => {
    if (!enabled && results.size === 0) return;
    stopTimer();
    suppressClick.current = true;
    const draft = useComposerDraftStore.getState().getComposerDraft(input.draftTarget);
    const batch = boxSendStates.get(key)?.batch;
    if (
      !busy &&
      batch &&
      ((batch.promptAfterClear && batch.isCleared) ||
        (composerDraftHasUserContent(draft) &&
          (composerDraftContentChanged(batch.draft, draft) || batch.finished)) ||
        (!batch.isCleared && !composerDraftHasUserContent(draft) && results.size > 0))
    )
      dropBoxBatch(key);
    setOpen(true);
    onOpenChange(true);
  };
  const send = async () => {
    const state = boxSendStates.get(key);
    if (state && isSendingResults(state.results)) return;
    let existingBatch = state?.batch ?? null;
    const currentDraft = useComposerDraftStore.getState().getComposerDraft(input.draftTarget);
    if (
      existingBatch &&
      ((existingBatch.promptAfterClear && existingBatch.isCleared) ||
        (!existingBatch.isCleared && !composerDraftHasUserContent(currentDraft)))
    ) {
      dropBoxBatch(key);
      existingBatch = null;
    }
    const draft = existingBatch?.draft ?? currentDraft;
    if (!draft || !composerDraftHasUserContent(draft)) return;
    const batch = existingBatch ?? new BoxBatch(input, draft);
    batch.refreshInput(input);
    const priorResults = existingBatch ? (state?.results ?? noResults) : noResults;
    const targets = eligible.filter(
      (box) => selected.has(box.id) && priorResults.get(box.id)?.status !== "opened",
    );
    if (targets.length === 0) return;
    setBoxSendState(key, {
      batch,
      selected,
      results: new Map([
        ...priorResults,
        ...targets.map((box) => [box.id, { status: "sending" } as const] as const),
      ]),
    });
    const settle = (id: EnvironmentId, result: BoxResult) => {
      const current = boxSendStates.get(key);
      if (current?.batch !== batch) return;
      setBoxSendState(key, { ...current, results: new Map(current.results).set(id, result) });
    };
    let hadSuccess = false;
    await Promise.all(
      targets.map(async (box) => {
        try {
          let attempt = batch.attemptFor(box.id);
          const value = await sendComposerToBox(batch.input, box.id, draft, attempt).catch(
            (error: unknown) => {
              if (!recordedBoxLaunchRejection(error)) throw error;
              attempt = batch.attemptFor(box.id, true);
              return sendComposerToBox(batch.input, box.id, draft, attempt);
            },
          );
          batch.accept(box.id);
          if (!hadSuccess) {
            hadSuccess = true;
            const store = useComposerDraftStore.getState();
            if (
              !composerDraftContentChanged(draft, store.getComposerDraft(batch.input.draftTarget))
            ) {
              batch.ignoreNextClear = true;
              batch.promptAfterClear = false;
              batch.markCleared();
              store.clearComposerContent(batch.input.draftTarget);
            }
          }
          settle(box.id, { status: "opened", value });
        } catch (error) {
          settle(box.id, {
            status: "failed",
            error: error instanceof Error ? error.message : gt`Failed to send message.`,
          });
        }
      }),
    );
    if (batch.finished) batch.release();
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) suppressClick.current = false;
        setOpen(next);
        onOpenChange(next);
      }}
    >
      <span
        ref={anchor}
        className="inline-flex touch-manipulation select-none"
        onPointerDownCapture={(event) => {
          stopTimer();
          suppressClick.current = false;
          if (
            event.button !== 0 ||
            ((event.target as HTMLElement).closest("button")?.disabled && results.size === 0)
          )
            return;
          timer.current = setTimeout(show, 500);
        }}
        onPointerUpCapture={stopTimer}
        onPointerCancel={stopTimer}
        onPointerLeave={stopTimer}
        onContextMenu={(event) => {
          event.preventDefault();
          show();
        }}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            event.stopPropagation();
            show();
          } else suppressClick.current = false;
        }}
        onClickCapture={(event) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {children}
      </span>
      <PopoverPopup
        anchor={anchor}
        width="md"
        side="top"
        align="end"
        touchBackdrop
        aria-label={gt`Send to boxes`}
        {...composerFloatingLayerProps}
      >
        <div className="grid gap-3 px-4">
          <PopoverTitle>{gt`Send to boxes`}</PopoverTitle>
          <p className="text-muted-foreground text-xs">{gt`Open a new thread on each selected box.`}</p>
          <div className="flex justify-start">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy || results.size > 0}
              onClick={() => setSelected(new Set(eligible.map((box) => box.id)))}
            >{gt`Select all online`}</Button>
          </div>
          <div className="grid max-h-72 gap-3 overflow-y-auto">
            {[...boxes.values()].map((box) => {
              const result = results.get(box.id);
              return (
                <div key={box.id} className="grid gap-1">
                  <label className="flex items-start gap-2 text-sm">
                    <Checkbox
                      aria-label={box.label}
                      checked={selected.has(box.id)}
                      disabled={busy || results.size > 0 || box.reason !== null}
                      onCheckedChange={(checked) =>
                        setSelected((previous) => {
                          const next = new Set(previous);
                          if (checked) next.add(box.id);
                          else next.delete(box.id);
                          return next;
                        })
                      }
                    />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="break-words font-medium">{box.label}</span>
                      <span className="text-muted-foreground text-xs">
                        {box.reason ?? gt`Online`}
                      </span>
                    </span>
                    <CircleIcon
                      className={
                        box.online
                          ? "size-2.5 shrink-0 fill-success text-success"
                          : "size-2.5 shrink-0 fill-muted-foreground text-muted-foreground"
                      }
                      aria-hidden="true"
                    />
                  </label>
                  {result ? (
                    <div className="ml-6 min-w-0 break-words text-xs" aria-live="polite">
                      {result.status === "sending" ? (
                        <span className="flex items-center gap-1.5">
                          <Spinner size="xs" />
                          {gt`Sending message`}
                        </span>
                      ) : result.status === "failed" ? (
                        <span className="flex gap-1.5 text-destructive">
                          <XIcon className="size-3 shrink-0" />
                          {result.error}
                        </span>
                      ) : (
                        <div className="grid gap-1">
                          <Link
                            to="/$environmentId/$threadId"
                            params={{ environmentId: box.id, threadId: result.value.threadId }}
                            className="flex items-center gap-1.5 text-primary underline"
                          >
                            <CheckIcon className="size-3" />
                            {gt`Open thread`}
                          </Link>
                          <span className="text-muted-foreground">
                            {result.value.scratch ? gt`Scratch thread` : result.value.project} ·{" "}
                            {result.value.provider} · {result.value.model}
                          </span>
                          {result.value.skippedAttachments > 0 ? (
                            <span className="text-muted-foreground">{gt`Some attachments could not be sent to this box.`}</span>
                          ) : null}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="flex justify-end gap-2">
            {results.size > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mr-auto"
                disabled={busy}
                onClick={() => {
                  dropBoxBatch(key);
                  close();
                }}
              >{gt`Discard results`}</Button>
            ) : null}
            <Button type="button" variant="ghost" size="sm" onClick={close}>{gt`Close`}</Button>
            <Button
              type="button"
              size="sm"
              disabled={
                busy ||
                (!draftHasContent &&
                  ![...results.values()].some((result) => result.status === "failed")) ||
                !eligible.some(
                  (box) => selected.has(box.id) && results.get(box.id)?.status !== "opened",
                )
              }
              onClick={() => void send()}
            >
              {[...results.values()].some((result) => result.status === "failed")
                ? gt`Retry failed boxes`
                : gt`Send to boxes`}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
