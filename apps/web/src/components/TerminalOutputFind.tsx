import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";
import { formatThreadFindCount, stepThreadFindIndex } from "./chat/threadFind";
import { Button } from "./ui/button";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";

function findOffsets(text: string, query: string) {
  if (!query) return [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Array.from(text.matchAll(new RegExp(literal, "giu")), (match) => match.index);
}

export function TerminalOutputFind({
  snapshot,
  onRefresh,
  onClose,
}: {
  snapshot: { text: string; time: string };
  onRefresh: () => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<number | null>(null);
  const { text, time } = snapshot;
  const offsets = findOffsets(text, query);
  const current = index ?? offsets.length - 1;
  const start = offsets[current];
  const step = (delta: number) => setIndex(stepThreadFindIndex(current, offsets.length, delta));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup initialFocus={input} className="max-w-3xl">
        <div className="flex min-h-0 flex-col gap-3 p-4">
          <div className="pr-8">
            <DialogTitle>{gt`Find in terminal output`}</DialogTitle>
          </div>
          <InputGroup role="search">
            <InputGroupInput
              ref={input}
              aria-label={gt`Search`}
              placeholder={gt`Search`}
              value={query}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setQuery(event.target.value);
                setIndex(null);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                )
                  return;
                event.stopPropagation();
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }}
            />
            <InputGroupAddon align="inline-end">
              <span role="status" className="text-xs tabular-nums">
                {query && formatThreadFindCount(current, offsets.length)}
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Previous match`}
                disabled={!offsets.length}
                onClick={() => step(-1)}
              >
                <ChevronUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Next match`}
                disabled={!offsets.length}
                onClick={() => step(1)}
              >
                <ChevronDownIcon />
              </Button>
            </InputGroupAddon>
          </InputGroup>
          <pre
            ref={(node) => {
              if (node && start === undefined) node.scrollTop = node.scrollHeight;
            }}
            className="max-h-[min(55dvh,28rem)] min-h-0 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap select-text"
          >
            {start === undefined ? (
              text
            ) : (
              <>
                {text.slice(0, start)}
                <mark
                  key={start}
                  ref={(node) => node?.scrollIntoView({ block: "center" })}
                  className="rounded-sm bg-primary text-primary-foreground"
                >
                  {text.slice(start, start + query.length)}
                </mark>
                {text.slice(start + query.length)}
              </>
            )}
          </pre>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {gt`Output snapshot`} · {time}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Refresh`}
              onClick={() => {
                onRefresh();
                setIndex(null);
                input.current?.focus();
              }}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
