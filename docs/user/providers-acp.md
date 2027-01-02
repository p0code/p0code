# ACP providers

p0code can run installed ACP commands or coding agents from the official
[ACP Registry](https://agentclientprotocol.com/get-started/registry). Registry agents bring their
own models, tools, and sign-in, while p0code provides projects, threads, checkpoints, and task
delegation.

Agents that p0code supports as their own providers, such as Codex, Claude, Cursor, Grok, OpenCode,
Pi, [GitHub Copilot](./providers-copilot.md), and [Antigravity](./providers-antigravity.md), don't appear in the Registry list. Enable them in
**Settings → Providers** instead.

p0code prefers the current ACP v2 preview protocol and uses its richer messages, usage, plans,
configuration, compaction, and agent-terminal updates when the agent supports them. It also
negotiates ACP v1 for Registry agents that have not migrated yet, so they continue to work through
the same generic integration.

Claude Agent uses the ACP v2 preview by default for Registry and local `claude-agent-acp`
commands. If you encounter preview issues, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the
provider instance's environment overrides to use ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider → Show more**, search for an agent compatible with your server, click **Add**, and complete sign-in. Registry agents are third-party code—review an agent's source and license before adding it.
- **Local ACP command**: Under **Show more → Local ACP command**, enter the executable path/name, literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name.

### Hermes Agent

1. [Install Hermes Agent](https://hermesagent.com/docs/getting-started/quickstart)
   on the machine running your p0code environment. Run `hermes setup` there and choose a model.
   If your installation is minimal, make sure it includes ACP support.
2. In **Settings → Providers → Add provider**, choose **Hermes Agent**. This runs
   [`hermes acp`](https://hermesagent.com/docs/user-guide/features/acp)
   locally on that environment. If `hermes` is outside the server's PATH, open **Show more** and
   enter the full executable path. No separate registry installation is needed.
3. Choose **Next**, name the account, and select **Add instance**. Once the ACP check succeeds,
   select the account in a thread or in your captain's model picker. Your chosen model provider may charge for use.

To keep an ACP account for captains, turn off **Show in thread model picker** in that account's settings.
It stays available in threads already using it. This setting changes visibility only. It does not
disable the account or change which profiles can access it.

## Installation and updates

Registry agents run on your p0code server (including when accessed remotely) and install under `<t3-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. p0code checks for Registry updates in the background and installs them on the next provider refresh. Set **Executable override** to use your own local binary instead.

## Sign in

Local commands require no registry entry or download. Environment overrides apply to the command;
credentials and skills remain managed by the installed agent or its wrapper. Models and reasoning
options come from ACP, including model IDs that contain JSON. p0code launches the executable directly
without expanding shell expressions.

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment** settings.

Registry agents always run on the machine that hosts your p0code server. That stays true when you
connect through `app.t3.codes` or a relay.

Agents install under `tools/<agent-id>/<version>/` inside T3 home. p0code verifies SHA-256 when the Registry entry
provides one; entries without a checksum retain the Registry's HTTPS distribution guarantee.
Registry `npx` and `uvx` packages use T3-owned npm prefixes and Python tool directories at the exact
version published by the Registry. Their commands are available in a new server terminal for
sign-in and direct use. Removing an agent's last provider instance removes T3-managed binary files
but keeps package installs. To use an existing local binary, set **Executable override** explicitly.

p0code checks the Registry for new versions in the background and installs them for T3-managed
agents on the next provider check; a check is skipped while that agent is starting a session.
Refreshing providers in Settings checks the Registry right away.

## Signing in

Open the agent's account section in **Settings → Providers** on web or desktop. Choose
**Sign in** and, if the agent offers several methods, select one. For an installed, configured
provider, mobile also offers **Settings → Providers**.

Browser sign-in shows the agent's URL and waits for you to open or copy it before telling the
agent to proceed. The page opens on your device, while the agent runs on the environment.
Terminal methods run in an in-app terminal on that environment. On mobile, send responses
through the terminal response field. p0code reconnects after terminal login and waits for the
agent to confirm sign-in before reporting success. You can cancel or retry an expired attempt.

Browser and terminal sign-in leave credentials in the agent's own store. Agents that use API keys
through environment variables still take those keys in the instance's environment settings.
A configured environment or agent home applies to both sign-in and chat.

If the agent advertises logout, choose **Sign out**. Changing a shared agent login stops running
threads for instances of that same agent on the environment. Thread history and workspace files
are kept. ACP does not describe account isolation, so adding another instance does not guarantee
a separate account; use the agent's own configuration to isolate accounts when supported.

If an agent cannot complete its advertised flow remotely, its CLI remains available on the
server. For example, Codex supports `codex login --device-auth`, and Grok Build supports
`grok login --device-auth`.

## Models and options

The model picker lists the models the agent reports. If the agent reports none, or hides some, add
your own model IDs under **Custom models** in the instance settings.

Other settings the agent offers, such as reasoning effort or approval mode, appear in the
composer's model picker, beside the model list, like they do for built-in providers. Models and options that change while an agent
is running update the picker without waiting for another provider probe.

## Commands and skills

Slash commands the agent provides appear under **Provider** in the `/` menu while a session is
running. Commands the agent names with a `$` prefix appear in p0code's `$` skill menu instead.

## Native sessions

When an agent advertises ACP session listing and import support, expand its provider card,
choose a project, and select **List sessions**. Importing one creates a deterministic T3 thread
backed by that native session. Importing the same agent session again returns the existing thread,
including when another client performs the import.

The thread keeps the native session's title and last-update value as provider metadata without
overwriting a title you set in p0code. Agents that report ACP context usage drive the thread details
context window and cumulative cost metadata. See
[commands and skills](./composer.md#commands-and-skills) to show it on web and desktop.
Text resources and links render as assistant output;
binary resources, images, and audio that p0code cannot render yet appear as explicit placeholders
instead of disappearing.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, p0code answers according to the thread's [permission mode](./permission-modes.md):

When a registry agent asks for approval, p0code answers by the thread's
[permission mode](./permission-modes.md): **Supervised** shows the request in the conversation,
**Auto-accept edits** approves edits and shows the rest, and **Auto** and **Full access** approve
automatically. File reads and searches never wait for approval.

Devin runs its commands through p0code's terminals, and those commands follow the thread's
permission mode. For other agents, p0code shows the command, output, and exit status the agent
reports but does not run or stop their terminals.

Registry agents can schedule work and use T3's MCP tools. Child-task presentation depends on what
the agent exposes: ACP has no portable native subagent-lineage contract, so richer delegation views
remain agent-specific.

## Checkpoints

Checkpoint rollback restores your files as usual. ACP agents cannot rewind their own conversation,
so the next turn after a rollback starts a fresh agent session and p0code sends it the kept
conversation, without the turns you rolled back.

Select an ACP model in **Settings → Threads → Text generation model** to use it for generated text,
such as thread titles, commit messages, and pull request descriptions. Branch names use this model
unless a source-control writer model is configured. Each request opens a separate session outside
the project checkout. T3 requests session deletion when the agent supports it. The agent controls
whether it retains session history.

## Advanced configuration

- **Executable override** runs an existing local executable instead of the managed distribution,
  keeping the registry-declared arguments and environment.
- **Authentication method** picks a specific method when the agent advertises more than one.
- **Custom models** adds model IDs the agent does not report.
