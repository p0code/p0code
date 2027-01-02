import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { BookmarkIcon, FileIcon, FileTextIcon, SearchIcon } from "lucide-react";
import { memo, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

import { RelativeTime } from "../RelativeTime";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { type PromptStashEntry } from "../../promptStashStore";
import { ComposerBanner } from "./ComposerBanner";

const SNIPPET_MAX_CHARS = 90;
const COMPOSER_TEXTBOX_SELECTOR = 'textarea, [role="textbox"]';
const snippetGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A stash action can close the menu before the held key stops repeating.
function suppressHeldKey(key: "Backspace" | "Enter", composerForm: HTMLFormElement | null) {
  const heldKey = new AbortController();
  const capture = { capture: true, signal: heldKey.signal };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    // A fresh press also clears the listener if the browser missed the keyup.
    if (event.type === "keyup" || !event.repeat) {
      heldKey.abort();
      return;
    }
    if (!(event.target instanceof Node && composerForm?.contains(event.target))) return;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("keydown", onKey, capture);
  window.addEventListener("keyup", onKey, capture);
  window.addEventListener("blur", () => heldKey.abort(), { signal: heldKey.signal });
}

function missingImageCount(entry: PromptStashEntry): number {
  return entry.droppedImageNames.length + (entry.unreadableImageNames?.length ?? 0);
}

function stashPromptText(entry: PromptStashEntry): string {
  return assistantCitationsToPlainText(
    composerFileLinksToPlainText(
      replaceComposerContextReferences(entry.prompt, (reference) => reference.label),
    ),
  )
    .trim()
    .replace(/\s+/g, " ");
}

function matchesStashEntry(entry: PromptStashEntry, query: string): boolean {
  const matches = (value: string) => value.toLowerCase().includes(query);
  return (
    matches(stashPromptText(entry)) ||
    entry.attachments.some(({ name }) => matches(name)) ||
    !!entry.files?.some(({ name }) => matches(name)) ||
    entry.droppedImageNames.some(matches) ||
    !!entry.unreadableImageNames?.some(matches)
  );
}

function stashEntrySnippet(entry: PromptStashEntry, resolve: MessageResolver = m): string {
  const trimmed = stashPromptText(entry);
  if (trimmed.length > 0) {
    if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
    const end =
      snippetGraphemes.segment(trimmed).containing(SNIPPET_MAX_CHARS)?.index ?? SNIPPET_MAX_CHARS;
    return `${trimmed.slice(0, end).trimEnd()}…`;
  }
  const imageCount =
    entry.attachments.length + missingImageCount(entry) + (entry.pendingImageCount ?? 0);
  const fileCount = entry.files?.length ?? 0;
  const attachmentCount = imageCount + fileCount;
  if (attachmentCount === 0) {
    return resolve(msg("(empty)"));
  }
  if (imageCount > 0 && fileCount > 0) {
    return resolve(
      msg`${plural(
        { count: attachmentCount },
        {
          one: part`(${{ count: attachmentCount }} attachment)`,
          other: part`(${{ count: attachmentCount }} attachments)`,
        },
      )}`,
    );
  }
  return fileCount > 0
    ? resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} file)`,
            other: part`(${{ count: attachmentCount }} files)`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count: attachmentCount },
          {
            one: part`(${{ count: attachmentCount }} image)`,
            other: part`(${{ count: attachmentCount }} images)`,
          },
        )}`,
      );
}

/** Window capture gives the open menu priority over composer key handlers. */
export const ComposerStashMenu = memo(function ComposerStashMenu(props: {
  entries: ReadonlyArray<PromptStashEntry>;
  stashShortcutLabel: string | null;
  composerFormRef: RefObject<HTMLFormElement | null>;
  onRestore: (entry: PromptStashEntry) => void;
  onDelete: (entry: PromptStashEntry) => void;
  onClose: () => void;
}) {
  const {
    entries: allEntries,
    stashShortcutLabel,
    composerFormRef,
    onRestore,
    onDelete,
    onClose,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const search = query.trim().replace(/\s+/g, " ").toLowerCase();
  const entries = search
    ? allEntries.filter((entry) => matchesStashEntry(entry, search))
    : allEntries;
  const [highlightedId, setHighlightedId] = useState<string | null>(entries[0]?.id ?? null);

  const highlightedEntry = entries.find((entry) => entry.id === highlightedId) ?? entries[0];
  const drawerRef = useRef<HTMLDivElement>(null);
  const focusBeforeOpenRef = useRef<HTMLElement | null>(null);

  // Both listeners read entries, highlight and callbacks at event time, so they subscribe
  // once for the menu's lifetime instead of on every highlight change.
  const closeOnOutsidePointer = useEffectEvent((event: PointerEvent) => {
    const drawer = drawerRef.current;
    if (
      (drawer && event.composedPath().includes(drawer)) ||
      (event.target instanceof Element && event.target.closest('[data-prompt-stash-badge="true"]'))
    ) {
      return;
    }
    onClose();
  });

  const handleDelete = (entry: PromptStashEntry) => {
    const index = entries.findIndex(({ id }) => id === entry.id);
    const neighbor = entries[index + 1] ?? entries[index - 1];
    setHighlightedId(neighbor?.id ?? null);
    onDelete(entry);
  };

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    const target = event.target;
    if (
      !(target instanceof Node) ||
      (target !== document.body &&
        !(target instanceof Element && target.closest('[data-prompt-stash-badge="true"]')) &&
        !drawer.contains(target) &&
        !composerFormRef.current?.querySelector(COMPOSER_TEXTBOX_SELECTOR)?.contains(target))
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      const focusBeforeOpen = focusBeforeOpenRef.current;
      if (focusBeforeOpen?.isConnected) focusBeforeOpen.focus({ preventScroll: true });
      return;
    }
    const inSearch = target instanceof HTMLInputElement && drawer.contains(target);
    // Editing the query (including Mod+Backspace) must never delete a saved prompt.
    if (inSearch && event.key === "Backspace") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (entries.length === 0) return;
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      const currentIndex = entries.findIndex((entry) => entry.id === highlightedEntry?.id);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const normalizedIndex = currentIndex >= 0 ? currentIndex : offset === 1 ? -1 : 0;
      const nextIndex = (normalizedIndex + offset + entries.length) % entries.length;
      setHighlightedId(entries[nextIndex]?.id ?? null);
      const nextButton =
        drawer.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")[nextIndex];
      nextButton?.scrollIntoView({ block: "nearest" });
      if (!inSearch && drawer.contains(document.activeElement)) {
        nextButton?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Enter") {
      if (inSearch) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
        // A focused restore button would otherwise fire its native click.
        if (
          target instanceof Element &&
          drawer.contains(target) &&
          target.closest("[data-stash-restore]")
        ) {
          event.preventDefault();
        }
        return;
      }
      // Enter on a restore button follows the highlight, which can move without focus.
      if (
        drawer.contains(target) &&
        target instanceof Element &&
        target.closest("button[aria-label]:not([data-stash-restore])")
      ) {
        return;
      }
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Enter", composerFormRef.current);
      onRestore(highlightedEntry);
      return;
    }
    if (
      event.key === "Backspace" &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey
    ) {
      if (!highlightedEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      suppressHeldKey("Backspace", composerFormRef.current);
      handleDelete(highlightedEntry);
    }
  });

  const focusOnOpen = useEffectEvent(() => {
    const drawer = drawerRef.current;
    const active = document.activeElement;
    if (!drawer || !active || active === document.body || drawer.contains(active)) return;
    // StrictMode replays this effect after focus has moved, so keep the first opener.
    if (active instanceof HTMLElement && !focusBeforeOpenRef.current) {
      focusBeforeOpenRef.current = active;
    }
    if (active.closest('[data-prompt-stash-badge="true"], [role="dialog"], [role="alertdialog"]')) {
      return;
    }
    const textbox = composerFormRef.current?.querySelector<HTMLElement>(COMPOSER_TEXTBOX_SELECTOR);
    if (textbox?.contains(active)) return;
    const disabledSelector =
      ':disabled, [aria-disabled="true"], [aria-readonly="true"], [contenteditable="false"]';
    if (textbox && !textbox.matches(disabledSelector)) textbox.focus({ preventScroll: true });
    if (!textbox?.contains(document.activeElement)) drawer.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves initial focus when opened from outside the composer and subscribes capture-phase listeners
  useEffect(() => {
    focusOnOpen();
    const onPointerDown = (event: PointerEvent) => closeOnOutsidePointer(event);
    const onKeyDown = (event: KeyboardEvent) => handleKeyDown(event);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  return (
    <ComposerBanner.Root
      ref={drawerRef}
      tabIndex={-1}
      className="flex min-h-0 flex-col focus:outline-none after:shrink-0"
      data-composer-stash-drawer="true"
    >
      <ComposerBanner.Row className="relative">
        <ComposerBanner.Icon>
          <BookmarkIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="text-muted-foreground">
          <button
            type="button"
            className="cursor-pointer truncate before:absolute before:inset-0 before:rounded-xl hover:before:bg-foreground/5 focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
            aria-label={gt`Close stash`}
            aria-expanded="true"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onClose}
          >
            {gt({ context: "noun, saved prompts set aside for later" })`Stash`}
          </button>
          {allEntries.length > 1 || query ? (
            <label className="relative ms-auto flex h-6 min-w-0 max-w-44 flex-1 items-center gap-1 rounded-md bg-foreground/5 px-1.5 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring">
              <SearchIcon className="size-3 shrink-0" aria-hidden />
              <input
                type="search"
                dir="auto"
                value={query}
                placeholder={gt({ context: "search field placeholder" })`Search`}
                aria-label={gt`Stashed prompts`}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  setHighlightedId(null);
                }}
                className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
              />
            </label>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Count>
            {search ? `${entries.length}/${allEntries.length}` : entries.length}
          </ComposerBanner.Count>
          <ComposerBanner.ToggleIcon expanded />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll className="flex flex-col">
        <ComposerBanner.Children render={<ul role="list" />} aria-label={gt`Stashed prompts`}>
          {allEntries.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                <T>Nothing stashed yet.</T>
                {stashShortcutLabel ? (
                  <>
                    {" "}
                    <T>
                      Press <Var>{stashShortcutLabel}</Var> with a prompt in the composer to stash
                      it.
                    </T>
                  </>
                ) : null}
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : entries.length === 0 ? (
            <ComposerBanner.Row render={<li />}>
              <ComposerBanner.Icon />
              <ComposerBanner.Content className="text-muted-foreground">
                {gt`No results found.`}
              </ComposerBanner.Content>
            </ComposerBanner.Row>
          ) : (
            entries.map((entry) => {
              const snippet = stashEntrySnippet(entry, m);
              return (
                <ComposerBanner.Row
                  render={<li />}
                  key={entry.id}
                  data-stash-entry={entry.id}
                  data-highlighted={highlightedEntry?.id === entry.id || undefined}
                  className={cn(
                    "relative rounded-sm",
                    highlightedEntry?.id === entry.id &&
                      "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                  )}
                  onMouseMove={() => {
                    if (highlightedId !== entry.id) setHighlightedId(entry.id);
                  }}
                  onFocus={() => setHighlightedId(entry.id)}
                >
                  <ComposerBanner.Icon>
                    <FileTextIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content>
                    <button
                      type="button"
                      className="min-w-0 flex-1 cursor-pointer truncate text-start text-foreground/80 outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
                      data-stash-restore={entry.id}
                      dir={markdownProseDirection(snippet)}
                      aria-label={gt`Restore stashed prompt: ${{ snippet }}`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onRestore(entry)}
                    >
                      {snippet}
                    </button>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    {entry.pendingImageCount ? (
                      <span className="shrink-0 text-muted-foreground">
                        {gt`${plural(
                          { count: entry.pendingImageCount },
                          {
                            one: part`saving ${{ count: entry.pendingImageCount }} image…`,
                            other: part`saving ${{ count: entry.pendingImageCount }} images…`,
                          },
                        )}`}
                      </span>
                    ) : missingImageCount(entry) > 0 ? (
                      <span className="shrink-0 text-warning-foreground">
                        {gt`${plural(
                          { count: missingImageCount(entry) },
                          {
                            one: part`${{ count: missingImageCount(entry) }} image dropped`,
                            other: part`${{ count: missingImageCount(entry) }} images dropped`,
                          },
                        )}`}
                      </span>
                    ) : null}
                    {entry.attachments.length > 0 ? (
                      <span className="flex shrink-0 items-center -space-x-1.5">
                        {entry.attachments.slice(0, 3).map((attachment) => (
                          <img
                            key={attachment.id}
                            src={attachment.dataUrl}
                            alt=""
                            aria-hidden="true"
                            className="size-4 rounded border border-border/70 object-cover"
                          />
                        ))}
                      </span>
                    ) : null}
                    {(entry.files?.length ?? 0) > 0 ? (
                      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                        <FileIcon className="size-3" aria-hidden />
                        {entry.files!.length}
                      </span>
                    ) : null}
                    <time
                      dateTime={entry.createdAt}
                      className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden"
                    >
                      <RelativeTime timestamp={entry.createdAt} />
                    </time>
                    <ComposerBanner.Dismiss
                      className="z-10"
                      aria-label={gt`Delete stashed prompt`}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => handleDelete(entry)}
                    />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              );
            })
          )}
        </ComposerBanner.Children>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
});
