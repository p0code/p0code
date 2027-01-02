import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { Dialog, DialogPopup } from "../ui/dialog";
import { ComposerStashMenu } from "./ComposerStashMenu";

function Composer({
  dialog = false,
  disabled = false,
  initialOpen = true,
  entryIds = ["first", "second"],
}: {
  dialog?: boolean;
  disabled?: boolean;
  initialOpen?: boolean;
  entryIds?: readonly string[];
}) {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [entries, setEntries] = useState(
    entryIds.map((id) => ({
      id,
      createdAt: "2026-10-01T00:00:00.000Z",
      prompt: `${id} prompt`,
      attachments: [],
      droppedImageNames: [],
    })),
  );
  const [draft, setDraft] = useState("Unsent draft");
  const [open, setOpen] = useState(initialOpen);
  const [dialogOpen, setDialogOpen] = useState(dialog);
  const [answer, setAnswer] = useState<string | null>(null);
  return (
    <div
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "s") {
          event.preventDefault();
          setOpen(true);
        }
      }}
    >
      <div tabIndex={-1} role="region" aria-label="Message timeline">
        <button type="button">Fork from this response</button>
      </div>
      <form ref={composerFormRef}>
        <textarea
          aria-label="Message"
          disabled={disabled}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="button" onClick={() => setAnswer("Continue")}>
          Continue
        </button>
        <p role="status">{answer ? `Selected: ${answer}` : "Choose an answer"}</p>
      </form>
      <input aria-label="Search threads" />
      <button
        type="button"
        data-prompt-stash-badge="true"
        aria-label={`Stashed prompts: ${entries.length}. Open stash.`}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setOpen((current) => !current)}
      >
        Open stash
      </button>
      {open && (
        <ComposerStashMenu
          composerFormRef={composerFormRef}
          entries={entries}
          stashShortcutLabel="Ctrl+S"
          onRestore={(entry) => {
            setDraft(entry.prompt);
            setEntries((current) => current.filter(({ id }) => id !== entry.id));
            setOpen(false);
          }}
          onDelete={(entry) => {
            setEntries((current) => current.filter(({ id }) => id !== entry.id));
            if (entries.length === 1) setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogPopup aria-label="Command palette">
          <input aria-label="Search commands" />
        </DialogPopup>
      </Dialog>
    </div>
  );
}

const editor = () => page.getByRole("textbox", { name: "Message" });
const stash = () => page.getByRole("list", { name: "Stashed prompts" });
const press = (keys: string) => userEvent.keyboard(keys);
const focus = (element: Element) => act(async () => (element as HTMLElement).focus());

it("restores the highlighted prompt on Enter from the stash badge while keeping drawer button Enter native", async () => {
  await using _screen = await render(<Composer initialOpen={false} />);
  const badge = page.getByRole("button", { name: /Open stash/ }).element();
  await focus(badge);
  await press("{Enter}");
  await expect.element(stash()).toBeInTheDocument();

  await press("{ArrowDown}{Enter}");
  await expect.element(editor()).toHaveValue("second prompt");
  await expect.element(stash()).not.toBeInTheDocument();

  await focus(badge);
  await press("{Enter}");
  await expect.element(stash()).toBeInTheDocument();
  await focus(page.getByRole("button", { name: "Delete stashed prompt" }).element());
  await press("{Enter}");
  await expect.element(stash()).not.toBeInTheDocument();
  await expect.element(editor()).toHaveValue("second prompt");
});

it("ignores Shift and Alt on Mod+Backspace while plain Mod+Backspace deletes on from the highlighted row", async () => {
  await using _screen = await render(<Composer entryIds={["first", "second", "third"]} />);
  await focus(editor().element());

  for (const chord of [
    "{Control>}{Shift>}{Backspace}{/Shift}{/Control}",
    "{Meta>}{Alt>}{Backspace}{/Alt}{/Meta}",
  ]) {
    await press(chord);
    await expect.element(stash().getByText("first prompt")).toBeVisible();
    await expect.element(stash().getByText("second prompt")).toBeVisible();
  }

  await press("{ArrowDown}{Control>}{Backspace}{/Control}");
  await expect.element(stash().getByText("second prompt")).not.toBeInTheDocument();

  await press("{Meta>}{Backspace}{/Meta}");
  await expect.element(stash().getByText("third prompt")).not.toBeInTheDocument();
  await expect.element(stash().getByText("first prompt")).toBeVisible();

  await press("{Control>}{Backspace}{/Control}");
  await expect.element(stash()).not.toBeInTheDocument();
});

it("searches full prompts and attachment names and restores the selected match", async () => {
  const entries = ["Unrelated", "Details ".repeat(16) + "Deploy logs", "Build", "Publish"].map(
    (prompt, i) => ({
      id: String(i),
      prompt,
      createdAt: "2026-10-01T00:00:00.000Z",
      attachments:
        i === 3
          ? [
              {
                id: "shot",
                name: "deploy.png",
                mimeType: "image/png",
                sizeBytes: 0,
                dataUrl: "data:,",
              },
            ]
          : [],
      droppedImageNames: [],
    }),
  );
  const onRestore = vi.fn();
  const onDelete = vi.fn();
  await using screen = await render(
    <ComposerStashMenu
      entries={entries}
      composerFormRef={{ current: null }}
      stashShortcutLabel={null}
      onRestore={onRestore}
      onDelete={onDelete}
      onClose={vi.fn()}
    />,
  );
  const search = screen.getByRole("searchbox");
  await search.fill("no match");
  await expect.element(stash().getByText("No results found.")).toBeVisible();
  await press("{Enter}");
  await search.fill("Publish");
  await press("{Control>}{Backspace}{/Control}");
  expect(onRestore).not.toHaveBeenCalled();
  expect(onDelete).not.toHaveBeenCalled();
  await search.fill("DEPLOY");
  await expect.element(stash().getByText(/Details/)).toBeVisible();
  await expect.element(stash().getByText("Publish")).toBeVisible();
  await expect.element(stash().getByText("Build")).not.toBeInTheDocument();
  await press("{ArrowDown}");
  await expect.element(search).toHaveFocus();
  await press("{Enter}");
  expect(onRestore).toHaveBeenCalledExactlyOnceWith(entries[3]);
});

it("returns focus to the unchanged draft when escaping stash search", async () => {
  await using screen = await render(<Composer initialOpen={false} />);
  await focus(editor().element());
  await press("{Control>}s{/Control}");
  await screen.getByRole("searchbox").fill("second");
  await press("{Escape}");
  await expect.element(stash()).not.toBeInTheDocument();
  await expect.element(editor()).toHaveFocus();
  await expect.element(editor()).toHaveValue("Unsent draft");
});
