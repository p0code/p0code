import { isElementOfAnyWindow } from "../../lib/ownerWindow";

/**
 * An Escape that closed the code's search box must not also close the dialog or sheet around it.
 * The code text marks every Escape as used, even with nothing to close, so that alone is not enough.
 */
export function isCodeSearchEscape(event: Event): boolean {
  return (
    event.defaultPrevented &&
    event
      .composedPath()
      .some((node) => isElementOfAnyWindow(node) && node.matches("[data-search-panel]"))
  );
}

interface FileEditorDismissalOptions {
  root: HTMLElement;
  editor: {
    setSelections: (selections: []) => void;
  };
  isBlocked: () => boolean;
  onDismiss: () => void;
}

function dismissFileEditorInteraction({
  root,
  editor,
  onDismiss,
}: Pick<FileEditorDismissalOptions, "root" | "editor" | "onDismiss">): void {
  onDismiss();
  editor.setSelections([]);

  const file = root.querySelector<HTMLElement>("diffs-container");
  const activeElement = file?.shadowRoot?.activeElement;
  if (activeElement instanceof HTMLElement) {
    activeElement.blur();
  }
}

function isFileEditorFocused(root: HTMLElement): boolean {
  const file = root.querySelector<HTMLElement>("diffs-container");
  return file?.shadowRoot?.activeElement?.hasAttribute("data-content") === true;
}

export function installFileEditorDismissal({
  root,
  editor,
  isBlocked,
  onDismiss,
}: FileEditorDismissalOptions): () => void {
  const handlePointerDown = (event: PointerEvent) => {
    if (isBlocked() || event.composedPath().includes(root)) return;
    dismissFileEditorInteraction({ root, editor, onDismiss });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isBlocked() || !isFileEditorFocused(root)) return;
    event.stopImmediatePropagation();
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    dismissFileEditorInteraction({ root, editor, onDismiss });
    root.closest<HTMLElement>('[data-slot="dialog-popup"]')?.focus({ preventScroll: true });
  };

  document.addEventListener("pointerdown", handlePointerDown, true);
  document.addEventListener("keydown", handleKeyDown, true);
  return () => {
    document.removeEventListener("pointerdown", handlePointerDown, true);
    document.removeEventListener("keydown", handleKeyDown, true);
  };
}
