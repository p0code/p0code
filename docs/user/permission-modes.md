# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                                                                            |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask. In ACP agents, OpenCode and Pi, changes inside `.git` ask too. |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones.                                                   |
| **Full access**       | Runs commands and edits without approval prompts.                                                                                           |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using T3 Code's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), T3 Code prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, and fx. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). In **Full access**, Claude's own settings can still require approval or block dangerous removals. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
- **Grok Build**: Restricted modes enable the SDK sandbox where supported. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **ACP Registry agents**: T3 Code answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

Muse Code offers only **Supervised** and **Full access**. A Muse thread already set to another mode
runs in **Supervised**.

p0code offers no **Auto-accept edits** for fx, and **Full access** only with fx 0.0.14 or later. An fx
thread set to a mode its fx lacks runs in **Supervised**.

Grok offers no **Auto-accept edits**. A Grok thread already set to it runs in **Supervised**. Grok
file-change approvals offer **Allow all edits this session**. Its command approvals have no
session-wide choice, because Grok would remember that command for the whole project.

ACP Registry agents run their own tools in their own mode; p0code answers their approval requests
by the permission mode. See [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

In **Full access**, commands that Codex's dangerous-command check would ask about run without
asking. Codex still asks before network access its managed network settings don't allow, unless
you already allowed commands for the session.

Claude can still ask in **Full access** when its settings disable bypass permissions or require
approval for an action. Dangerous-removal safety checks in bypass mode reject the command with
the original warning. Claude can use a safe rewrite when the warning supplies one; otherwise it
continues without the removal and tells you what it skipped.
While a Claude approval is pending, type a text reply to decline that request and give feedback
directly to the agent that asked, including a subagent. Other pending requests stay unanswered.

Antigravity can still send native approval requests in **Full access**. It only offers remembered
approvals for actions that support them.

Kiro offers only **Supervised** and **Full access**. In **Supervised** Kiro also asks you to
review a turn's file changes. See [Kiro permissions](./providers-kiro.md#permission-modes).

See the [provider guides](./install.md#providers) for setup and provider-specific limits.

## Bring your own permission reviewer

On the machine running p0code, set `P0CODE_PERMISSION_REVIEWER` to the absolute path of a trusted executable and restart the server. On desktop or mobile, select the machine in **Settings → Threads** and turn on **Custom permission reviewer** under **Approvals**. Select **Auto** in the thread's Permissions menu. Turning the switch off also stops pending reviews from granting approval. Unset the variable and restart to disable the hook. It is off by default.

This applies to **every Auto thread on that server**. The reviewer gets the approval text, which may contain private commands, paths or secrets. Keep the executable, its dependencies and credentials outside agent-writable folders. Only use a cloud reviewer if you trust it with this data. The hook sees requests that reach p0code after provider checks. It cannot intercept actions the provider runs without asking.

For a local model, copy [the Node example](./permission-reviewer.mjs) into a protected directory, set the model name and allowed project ID in the copy, and make it executable. It uses a loopback OpenAI-compatible chat completions endpoint. The example only considers an exact `git status` prompt in that project. All other prompts stay manual. Provider prompts may be summaries or include extra context. Do not treat them as verified command lines or execute their contents.

For example, start the server with an installed reviewer using

```sh
P0CODE_PERMISSION_REVIEWER=/opt/p0code/review.mjs p0 serve
```

### Reviewer protocol

p0code launches the executable without arguments in its own directory and writes one JSON line to standard input. It includes `threadId`, `projectId`, `requestId`, `attemptId`, `providerInstanceId`, `sessionId`, `kind`, `prompt`, and optional `reason` and `options`. Use these to restrict the projects and providers you review. Treat all text as untrusted.

- Print exactly `allow-once` and exit successfully to approve a single request. No other output grants permission. Print `ask` to leave the prompt open.
- Only live command, file-read and file-change prompts are eligible. Plan mode, explicit manual checks, push hooks and user questions stay manual. The hook cannot grant permanent or session access.
- Requests stay manual after 15 seconds, output over 4 KiB, a reviewer error or an ambiguous response. At most four reviews run concurrently. A manual answer takes precedence over a later review.
