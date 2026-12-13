import { Link } from "@tanstack/react-router";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { CheckIcon, CircleIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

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

function boxBatchKey(input: ComposerBoxesInput, draft: ComposerThreadDraftState): string {
  const raw = [
    composerTargetKey(input.draftTarget),
    draft.prompt,
    draft.images.map((image) => image.id).join(","),
    draft.files.map((file) => file.id).join(","),
    draft.terminalContexts.map((context) => context.id).join(","),
    draft.threadContexts.map((context) => context.contextId).join(","),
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
  const sending = useRef(false);
  const mounted = useRef(true);
  const batch = useRef<BoxBatch | null>(null);
  const [results, setResults] = useState<ReadonlyMap<EnvironmentId, BoxResult>>(new Map());
  const promptAfterClear = useRef(false);
  const ignoreClearTransition = useRef(false);
  const draftHasContent = useComposerDraftStore((store) =>
    composerDraftHasUserContent(store.getComposerDraft(input.draftTarget)),
  );
  const prevDraftHasContent = useRef(draftHasContent);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- latches when content typed after a box send cleared the draft is then sent or deleted, so a later retry cannot resurrect that prompt; the batch is dropped eagerly on that transition instead of lingering as pending results
  useEffect(() => {
    const wasHasContent = prevDraftHasContent.current;
    prevDraftHasContent.current = draftHasContent;
    if (wasHasContent && !draftHasContent) {
      if (ignoreClearTransition.current) {
        ignoreClearTransition.current = false;
      } else {
        promptAfterClear.current = true;
        const stale = sending.current ? null : batch.current;
        if (stale) {
          stale.evictAttempts();
          stale.release();
          batch.current = null;
          promptAfterClear.current = false;
          setResults(new Map());
        }
      }
    }
  }, [draftHasContent]);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<EnvironmentId>>(
    new Set([input.environmentId]),
  );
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
  const busy = [...results.values()].some((result) => result.status === "sending");
  const hasFailedResults = [...results.values()].some((result) => result.status === "failed");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the wrapping primary action mounted while box sends settle or failed results wait for retry, so closing the menu cannot discard them mid-flight
  useEffect(() => {
    onPendingResultsChange?.(hasFailedResults);
    onSendingResultsChange?.(busy);
  }, [busy, hasFailedResults, onPendingResultsChange, onSendingResultsChange]);
  const eligible = [...boxes.values()].filter((box) => box.reason === null);
  const stopTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispose the physical timer and batch-owned uploads when this control unmounts
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
      if (!sending.current) batch.current?.release();
      onOpenChange(false);
      onPendingResultsChange?.(false);
      onSendingResultsChange?.(false);
    };
  }, [onOpenChange, onPendingResultsChange, onSendingResultsChange]);
  const show = () => {
    if (!enabled && results.size === 0) return;
    stopTimer();
    suppressClick.current = true;
    const draft = useComposerDraftStore.getState().getComposerDraft(input.draftTarget);
    const staleTarget =
      batch.current !== null &&
      composerTargetKey(batch.current.input.draftTarget) !== composerTargetKey(input.draftTarget);
    if (
      !sending.current &&
      batch.current &&
      (staleTarget ||
        (promptAfterClear.current && batch.current.isCleared) ||
        (composerDraftHasUserContent(draft) &&
          (composerDraftContentChanged(batch.current.draft, draft) || batch.current.finished)) ||
        (!batch.current.isCleared && !composerDraftHasUserContent(draft) && results.size > 0))
    ) {
      batch.current.evictAttempts();
      batch.current.release();
      batch.current = null;
      promptAfterClear.current = false;
      setResults(new Map());
      if (staleTarget) setSelected(new Set([input.environmentId]));
    }
    setOpen(true);
    onOpenChange(true);
  };
  const send = async () => {
    if (sending.current) return;
    let existingBatch = batch.current;
    let priorResults = results;
    if (
      existingBatch &&
      composerTargetKey(existingBatch.input.draftTarget) !== composerTargetKey(input.draftTarget)
    ) {
      existingBatch.evictAttempts();
      existingBatch.release();
      existingBatch = null;
      batch.current = null;
      priorResults = new Map();
      setResults(new Map());
    }
    const currentDraft = useComposerDraftStore.getState().getComposerDraft(input.draftTarget);
    if (
      existingBatch &&
      ((promptAfterClear.current && existingBatch.isCleared) ||
        (!existingBatch.isCleared && !composerDraftHasUserContent(currentDraft)))
    ) {
      existingBatch.evictAttempts();
      existingBatch.release();
      existingBatch = null;
      batch.current = null;
      promptAfterClear.current = false;
      priorResults = new Map();
      setResults(new Map());
    }
    const draft = existingBatch?.draft ?? currentDraft;
    if (!draft || !composerDraftHasUserContent(draft)) return;
    const currentBatch = existingBatch ?? new BoxBatch(input, draft);
    if (!existingBatch) promptAfterClear.current = false;
    currentBatch.refreshInput(input);
    batch.current = currentBatch;
    const targets = eligible.filter(
      (box) => selected.has(box.id) && priorResults.get(box.id)?.status !== "opened",
    );
    if (targets.length === 0) return;
    sending.current = true;
    input.onBusyChange(true);
    setResults(
      (previous) =>
        new Map([
          ...previous,
          ...targets.map((box) => [box.id, { status: "sending" } as const] as const),
        ]),
    );
    let hadSuccess = false;
    await Promise.all(
      targets.map(async (box) => {
        let result: BoxResult;
        try {
          let attempt = currentBatch.attemptFor(box.id);
          const value = await sendComposerToBox(currentBatch.input, box.id, draft, attempt).catch(
            (error: unknown) => {
              if (!recordedBoxLaunchRejection(error)) throw error;
              attempt = currentBatch.attemptFor(box.id, true);
              return sendComposerToBox(currentBatch.input, box.id, draft, attempt);
            },
          );
          result = { status: "opened", value };
          currentBatch.accept(box.id);
          if (!hadSuccess) {
            hadSuccess = true;
            const store = useComposerDraftStore.getState();
            if (
              !composerDraftContentChanged(
                draft,
                store.getComposerDraft(currentBatch.input.draftTarget),
              )
            ) {
              ignoreClearTransition.current = true;
              store.clearComposerContent(currentBatch.input.draftTarget);
              currentBatch.markCleared();
              promptAfterClear.current = false;
            }
          }
        } catch (error) {
          result = {
            status: "failed",
            error: error instanceof Error ? error.message : gt`Failed to send message.`,
          };
        }
        setResults((previous) => new Map(previous).set(box.id, result));
      }),
    );
    sending.current = false;
    if (!mounted.current || currentBatch.finished) currentBatch.release();
    input.onBusyChange(false);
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
                  batch.current?.evictAttempts();
                  batch.current?.release();
                  batch.current = null;
                  promptAfterClear.current = false;
                  setResults(new Map());
                  setOpen(false);
                  onOpenChange(false);
                }}
              >{gt`Discard results`}</Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpen(false);
                onOpenChange(false);
              }}
            >{gt`Close`}</Button>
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
