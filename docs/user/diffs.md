# Diffs and workspace files

Inspect changes, browse or edit workspace files, and send line-specific feedback directly to your agent without leaving the thread.

## Diff pane

Open the Diff pane in the right panel (web and desktop) and choose a source from the source picker:

- **Turn changes**: Files edited, committed, or conflict-resolved by a specific turn (excludes unrelated files brought in by `git pull`/`merge`/`rebase`).
- **Uncommitted**: Current working-tree changes.
- **Changes**: Full branch comparison against your base branch.
- **Commits**: Inspect up to the newest 100 local commits individually.

In [multi-repo projects](./multi-repo-projects.md), use the repository picker beside the source picker to filter by repository.

To jump between files in the Diff pane or a pull request's **Code** tab, open the file tree and type part of a path in **Search files**. Press `Enter` to open the highlighted file. `↑` and `↓` open the previous or next matching file and wrap at either end. Press `Escape` to clear the filter.

- **Find in diff**: Click into a diff and press `mod+f` to search across all loaded files (automatically unfolds matching files; `Enter` / `Shift+Enter` navigates matches).

## Ask an agent to review files

On web and desktop, open **Changes**, **Uncommitted**, or a commit in the Diff pane. Select **Ask agent to review** in the toolbar. Choose files and what to check, then select **Add to draft**.

The list starts with the files shown in the pane, including collapsed files. Hidden test files stay out of the request. Search for part of a path such as `src/api/` and choose **Select only matches** to narrow the review to those files. To add or remove a group while keeping your other choices, toggle **All matches**. Clear the search to see the full selection.

The request includes the selected repository, comparison, and file paths. It asks for findings in chat with severity, file and line, impact, and a suggested fix.

The request appears after your existing draft. You can edit it before sending. Nothing is sent or posted automatically. For a working tree review, the agent reads the files as they exist when it runs.

## Workspace files

Open files from agent file links, the file picker, or the Diff pane to read or edit them (editing over a remote connection requires `filesystem:write`).

On web and desktop, a file link in the chat opens in a dialog, so the right panel keeps what it was showing. **Open in panel** moves the file beside the conversation, and folder links always open there. To open files in the panel every time, change **Settings → Chat → Open file links in**.

- Supports syntax-highlighted code/JSON, rendered and raw views for Markdown, HTML, CSV, and TSV, PDF previews, and ZIP browsing. Large files open automatically when the app and environment run on the same machine. If a remote file exceeds the preview download limit, select **Load anyway**.
- Files outside the workspace open read-only.

## Inline review comments

Select lines in any diff or workspace file to leave a review comment. Comments attach to your composer as inline context chips so you can collect feedback across multiple files and send it to the agent in one message.

## Diff settings

Configure defaults in **Settings → Diffs & pull requests**:

- **Diff layout**: Unified (stacked) or split (side-by-side).
- **Diff colors**: Standard or colorblind-friendly palettes.
- **Hide whitespace changes**: Ignore whitespace-only edits.
- **Default diff file state**: Expanded or collapsed by default.
- **Open pull requests and changes panels proactively**: Automatically open relevant panels when turns finish.
- **Open pull requests in T3 Code**: Open PR and local commit links inside T3 Code instead of an external browser (`Cmd/Ctrl+Click` always opens in your external browser).
