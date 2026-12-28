import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, CheckIcon, CopyIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useTheme } from "../../hooks/useTheme";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  if (!data?.output.text) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (data === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return data.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  return (
    <CommandOutputBody
      key={JSON.stringify([props.environmentId, props.threadId, props.itemId])}
      live={data.output}
    />
  );
}

function CommandOutputBody({ live }: { live: CommandOutputView["output"] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // A streaming replacement can discard older lines. Keep the user's view and Copy in sync.
  const [paused, setPaused] = useState<CommandOutputView["output"] | null>(null);
  const { text, truncated } = paused ?? live;
  const { resolvedTheme } = useTheme();
  const m = useMessages();
  const jump = m(msg("Jump to latest"));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && !paused) element.scrollTop = element.scrollHeight;
  });

  // Parse after all hooks to preserve the text/theme compiler cache.
  const spans = terminalOutputSpans(text, TERMINAL_PALETTES[resolvedTheme]);
  return (
    <div className="flex min-w-0 items-start gap-1">
      <div
        ref={scrollRef}
        aria-keyshortcuts="Space Shift+Space"
        onScroll={(event) => {
          const element = event.currentTarget;
          const following =
            element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
          setPaused(following ? null : (paused ?? live));
        }}
        className="max-h-80 min-w-0 flex-1 overflow-auto text-muted-foreground"
      >
        {truncated ? (
          <div className="italic">
            <T>Earlier output not shown</T>
          </div>
        ) : null}
        {spans.map((span, index) =>
          span.style === null ? (
            span.text
          ) : (
            // Spans never reorder and are rebuilt on each update.
            // oxlint-disable-next-line react/no-array-index-key
            <span key={index} style={span.style}>
              {span.text}
            </span>
          ),
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-1 pointer-coarse:gap-5">
        <CopyCommandOutput text={text} />
        {paused ? (
          <SharedTooltipTrigger
            label={jump}
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={jump}
                onClick={(event) => {
                  event.stopPropagation();
                  setPaused(null);
                }}
              />
            }
          >
            <ArrowDownIcon className="size-3" />
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>
  );
}

function CopyCommandOutput({ text }: { text: string }) {
  const gt = useGT();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(ref, error),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const label = gt`Copy to clipboard`;
  return (
    <SharedTooltipTrigger
      label={isCopied ? gt`Copied` : label}
      render={
        <Button
          ref={ref}
          variant="ghost-muted"
          size="icon-xs"
          aria-label={label}
          onClick={(event) => {
            event.stopPropagation();
            copyToClipboard(terminalOutputPlainText(text));
          }}
        />
      }
    >
      {isCopied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}
