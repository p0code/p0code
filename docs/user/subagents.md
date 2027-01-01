# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: To keep a standing roster of models for a thread, with a cheap orchestrator handing work to them, set up a [team](./teams.md).

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- **Inspect**: Click a subagent card in the conversation or open **Agents** in the thread to view its timeline.
- On web and desktop, open **Details** beside the background work summary to see what the thread is waiting for. When some tasks can keep running after the thread finishes, choose **Blocking only** to hide them. Filtering leaves every task running.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Fewer status updates**: Turn on **Settings → Labs → Fold background updates** on each device to fold short subagent, pull request and GitHub Actions updates once a newer reply replaces them. Answers to your messages and longer updates stay visible. Expand the work duration to see the folded updates.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **Judges panel**: Judges and their coordinator run at the permission mode set in **Settings → Threads → Judges** (Auto by default), lowered to the permission mode of the thread that starts the panel. Auto and Full access skip approval prompts; judges are only told to inspect, not prevented from editing. A provider without Auto uses Full access instead. If the provider reports that a judge’s model has exhausted its quota and gives a future reset time, the panel skips that judge and reports when to try again. When automatic account switching is enabled and another eligible account exists, the judge can still launch and use normal account recovery.
- **Blocked models**: In **Settings → Threads → Blocked for subagents**, block a whole account or single models. Agents then cannot start delegated tasks, judges or new threads on them, and they are left out of `orchestrator_capabilities`. A block is checked on the machine that runs the task, so a linked machine follows its own list. Provider-native subagents are not affected.
- **OpenCode sources** — Turn on **OpenRouter** under **Block OpenCode sources** to block every `openrouter/` model across current and future OpenCode accounts on that machine. Open **Allowed exceptions** and search for an account or model to allow individual pairs. Explicit account and model blocks take priority. Turning off a source block clears its exceptions.
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
