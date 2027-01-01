# Outside agents

Agents that p0code did not start can work with an environment through its MCP
server. They can read projects and threads, start and message threads, and
check which providers and models are available. This covers Claude Code or
Codex in your own terminal, ChatGPT, and bots that support MCP. Each agent signs
in once, and you choose what it may do.

## Add p0code to an assistant app

Open the command palette (`Cmd/Ctrl+K`) and choose **Use p0code in another
app (MCP)**, or use the button in **Settings → Sharing & access**. Pick the
app and follow the step for that app. Assistants like
Poke and Claude run in the cloud, so the environment needs a public HTTPS
address—a [self-hosted relay](./remote-access.md#self-hosted-relay) or another
origin agents can reach from the internet. To reach your other machines through
the same connection, turn on **Linked environments** in Sharing & access and
[link them](./remote-access.md#link-another-environment).

When the app opens the sign-in page, choose what it may do and approve it. On an
older environment, the wizard asks for the level and
gives you a code to paste instead. A code works once, for 5 minutes, and
approves only that level.

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

When a relay serves the environment, the copied URL is its relay address,
which agents can reach from anywhere. Otherwise it uses the route this device is
connected over, so an agent on the same device can reach it.

- **An agent on your own computers** can use `localhost` on the host, the
  relay, or any `https` address, such as
  [Tailscale HTTPS](./remote-access.md#tailscale-https). Signing in sends the
  agent's credentials to the environment, and agents only do that over `https`
  or to `localhost`. A plain-`http` LAN or Tailscale address, like
  `http://100.x.y.z:3773`, lets an agent find the environment but not finish
  signing in.
- **A hosted agent**, such as ChatGPT or a bot running in the cloud, must reach
  the environment from the internet. Use the relay address. A Tailscale
  address only works from your own tailnet.

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** p0code.

The first time an agent connects, it opens a sign-in page. When the agent
reaches the environment through a relay, the page opens on the environment's
own web app at its public origin, where you approve it without a code.
Otherwise the page opens on the environment.
Either page names the agent and where its access goes:

## Host scripts (`t3 thread`)

Only approve a sign-in you just started. On the environment's own page, enter a
code from **Use p0code in another app (MCP)**, **Settings → Sharing & access**,
or `p0 auth pairing create` on the host. A browser already signed in to the
environment with permission to manage access can approve without a code. On the
web app, **Use a sign-in code instead** opens the environment's own page.

A code from **Use p0code in another app (MCP)** already carries the level you
picked there. With another code, choose what the agent may do here: **Auto** is
selected by default, or the closest lower mode allowed by your organization’s
policy. Approving without a code starts at **Read only**:

- **Read only** lets the agent read projects and threads and see
  the available providers and models. It cannot change anything.
- **Supervised** through **Full access** also let it start, message and stop
  threads in every project. A thread it starts or steers cannot run with more
  permissions than the mode you chose. [Workflow runs](workflows.md) choose
  their own modes, so only **Full access** (or the highest mode your
  organization's policy allows) can start, answer, resume or cancel them,
  change what workflows store, or read webhook paths. Lower modes can still
  read runs.

## What outside agents can call

Some tools only work for an agent running inside a T3 thread, because they act
as that thread: subagents, secret requests, rendered HTML, the browser preview,
devices, and worktree handoff. They still appear in an outside agent's tool
list, but calling one returns an error saying it needs an agent running inside
p0code.

- To hand off work, start a thread with `t3_thread_launch`, then follow it with
  `t3_thread_wait` or `t3_thread_read`, instead of `create_threads` or
  `delegate_task`.
- Tools that default to the caller's own project or thread need an explicit
  `projectId` or `threadId`.
- To list threads across projects, call `t3_thread_list` with
  `allProjects: true`, or use `t3_thread_search`.
- A directly connected full-access client can call `t3_thread_switch_account` only when the
  machine also enables both account-switching Labs settings. See
  [Switch another thread’s account](./agent-account-switching.md).

## Claude Code

```sh
claude mcp add --transport http p0 https://<environment-address>/mcp
claude mcp login p0
```

`claude mcp login` opens the sign-in page in your browser. On a machine
without a browser, add `--no-browser`, open the printed URL elsewhere, and
paste the final URL back when asked. `claude mcp list` shows `p0` as connected
once you approve.

## Codex

```sh
codex mcp add p0 --url https://<environment-address>/mcp
codex mcp login p0
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it.
`codex mcp list` shows `p0` with OAuth once you approve.

## ChatGPT

Add the environment as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<environment-address>/mcp`, using the T3
   Connect address.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not
   need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give
it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself.
Agents without OAuth support cannot connect.

A bot that supports MCP Events (`io.modelcontextprotocol/events`) can learn
when something happens without reading threads over and over: a turn ended, an
agent waits on a person, a guest asked something, a watched pull request woke
its thread. [Workflow runs](workflows.md) are events too: a run started, paused,
resumed or ended, or waits on a person. A bot can poll, stream, or receive each
event type by webhook, narrowed to projects and threads or to workflows and
runs; runs another run started are left out unless asked for, as subagent
threads are, and narrowing thread events to a run picks out its agent steps.
The environment keeps its latest 1,000 milestones in memory, so a bot that was
away longer, or reconnects after a restart, is told some may be missing and
should reread what it cares about. Webhooks go only to public `https` addresses,
a subscription lasts at most an hour before the bot must renew it, and signing
the bot out ends its subscriptions. To test with a receiver on your own machine
or network, start the environment with `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS` set to
its host names, for example `localhost,127.0.0.1`; those hosts may also use
plain `http`.

## Scripts on the host

When a thread shows `needs input`, run `p0 thread questions "$id"` on its host
to read the questions and choices without answering. Add `--json` to get an
array grouped by request ID. An empty array means there are no pending
questions. Check the app for permission approvals and to answer multi-part forms.

On the machine that runs the environment, `p0 thread` uses the same tools
without a sign-in:

```sh
id=$(p0 thread start . "Find why the tests are slow")
p0 thread wait "$id"
p0 thread send "$id" "Now fix it" --wait
p0 thread show "$id"
# Requires Subagent tree in the CLI in Labs
p0 thread tree "$id"
p0 thread config "$id"
p0 thread runs "$id" --limit 5
p0 thread settle "$id"
p0 thread unsettle "$id"
p0 thread list --all-projects --needs-input
```

- Run `p0 thread models` to find provider instance IDs and model slugs on this host. Use `--provider codex-work` to select one account by its exact ID and `--search gpt` to look beyond the short list. Add `--json` for model options, provider constraints and counts of omitted models. The catalog reflects the host's agent settings. Individual projects can restrict providers further.
- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Use `--local` to start in the project folder even when new threads default to a worktree. It cannot be combined with `--worktree` or `--branch`.
- `p0 thread queue "$id"` lists waiting messages in delivery order with each run ID and up to 1,000 characters of text. Use `--run <run-id>` to read one message while it is still queued (up to 16,000 characters). Add `--json` for an array of previews or a single message with `queuedRunId`, `text` and `truncated`.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- Use `p0 thread wait "$id"` to collect a reply later without sending another message. It selects the latest run when you connect, skipping held messages. It follows restarts of that run and stops when the run ends, even if background tasks are still working. It uses the same exit codes and JSON format as `--wait`.
- To collect a specific reply after another message arrives, pass `--run <runId>` with the ID from `start --json` or `send --json`. When `send` answers a pending question, it returns a request ID instead. Keep using the original run ID.
- `p0 thread runs "$id"` lists the last 10 runs, newest first. Each row shows the run ID, status, request time, provider instance and requested model. If the provider reports a different model, the row shows `(ran …)`. If no model was reported, it shows `(unconfirmed)`. Use `--limit` to request 1 to 50 runs. Add `--json` for an array of run records with start and completion times.
- Settling removes an idle thread from the active list. If the thread is busy, the command fails. Retry once the work finishes. Unsettle it or send a message to bring it back.
- `p0 thread list` defaults to the project containing the current directory. Choose another with `--project <id-or-path>` or use `--all-projects` from any directory to include every project on this server. The latter shows project names in text output and keeps project IDs in `--json`.
- Add `--needs-input` to see only threads with a pending question or approval. `p0 thread send` answers a pending question instead of queuing a new turn. Review approvals in the app.
- Enable **Settings → Labs → Agents → Subagent tree in the CLI** on the target server first. This option is off by default. Then `p0 thread tree "$id"` shows the thread and its nested subagents across projects on this server. Look for `needs input` beside a child ID, then use `p0 thread show` with that ID to read the conversation. The tree follows unarchived subagents only. It skips forks, side chats and work delegated to other machines. Add `--json` for a flat list with each thread’s depth, parent ID, project ID, status and model.
- `p0 thread config "$id"` shows the saved provider, model and options. Add `--json` for the model selection. Change the selection in the app. The CLI connects as an outside client and cannot replace it.
- `p0 thread show --json` includes who created each message (`createdBy`), how it arrived (`creationSource`), and the sending thread on this machine (`senderThreadId`). Unknown values are `null`.

To find a thread when you only remember a branch, pull request or phrase, run
`p0 thread search "slow tests"`. It searches active threads across projects on
this host, skips subagents and shows up to 10 ranked matches. Message matches
include a short excerpt. Use the thread ID with `p0 thread show` to read more.

Use `--project .` to search the current project, or pass another project’s ID or
path. For scripts, `p0 thread search "slow tests" --limit 25 --json` returns an
array with thread IDs, project IDs and links when available. Search returns up
to 50 matches and can miss older messages.

### Find background work

Run `p0 thread tasks` to see pending tasks grouped by thread across projects on
this server, including work inside subagents. To find out what is keeping
threads in the current project from finishing, run `p0 thread tasks --project . --blocking`.
You can also pass a project ID or path.

Subagents and background jobs hold up completion. Commands and monitors do
so only when the agent is waiting for them. The list covers tasks reported by
unarchived threads, so it won't show every process on the machine. Add
`--json` for one object per task with the project and thread IDs and the full
description when available.

## View and control agent desktops

Open **Desktops** from the right panel’s **+** menu in p0code web or desktop.
The viewer requires full access to the environment. It opens in view-only mode
and pauses when hidden.

On Linux, opening the panel starts a private virtual display with an IceWM
taskbar, application menu and terminal. No physical display or separate viewer
service is required. The session has its own display, settings and D-Bus session.
It runs as the p0code server user and shares that user’s files and permissions.

The Linux DEB and RPM packages include the desktop dependencies. The CLI and
p0d installers offer to install missing packages on Debian, Ubuntu, Fedora
and Arch Linux. Set `P0CODE_LINUX_DESKTOP=1` for unattended setup with package
manager privileges or `P0CODE_LINUX_DESKTOP=0` to skip it. For AppImage or
existing servers, install the dependencies once on the Linux host. For example,
on Debian or Ubuntu run

```sh
sudo apt-get install --no-install-recommends xvfb icewm xterm xdotool dbus-daemon imagemagick xfonts-base x11-xserver-utils
```

The server starts the desktop on demand and never asks for sudo.

On Linux, select a desktop and choose **Control** to click, drag, scroll and
type. Drags are sent when you release the mouse. Press **Esc**, click **Stop
control** or focus another window to release control. Pausing, losing the
connection or switching desktops also releases control. Choose **Control**
again to resume. The agent can still use the same desktop while you control it.

If you already run an `agent-screens` adapter, p0code uses it first. Run the
adapter, daemon and p0code as the same user. Control requires xdotool on the
host or in the portable runtime beside the agent-screens launcher. Adapters
without a matching local virtual display remain view-only.

The desktop stays open when you close the tab or disconnect.
**Stop desktop** closes the desktop p0code started and all its applications.
Save your work first. Stopping the p0code server also closes that desktop.
Desktops started by other applications remain under their control.

To let agents see these desktops, turn on **Settings → Labs → Agent desktop access**
for that machine. It starts off. This switch controls the MCP tool only. You can
still open the viewer yourself. Reconnect clients that cache their tool list.

Once enabled, a running agent in Full access and Default mode with orchestration tools,
or a directly connected full-access MCP client, can call `agent_screens`
with no arguments to list desktops. Pass a listed ID such as
`{"screenId":"1"}` to get one JPEG. The agent can see everything in the
frame, even if the viewer is closed. Keep sensitive windows off those desktops.

## Computer use on the desktop

Open the target app first. In a p0code thread with MCP tools, try “Use
`computer_use` to show me the buttons in Calculator, then stop.” Use the
exact name of the running application. The desktop asks before sharing
control labels and visible text from that app's windows with the agent.
These can contain private information. Close sensitive windows first.

On the Mac hosting the thread, open **p0code Settings → Labs → Devices →
Computer use** and click **Set up Accessibility**. You can also click this
button above the composer after a blocked request. In **System Settings →
Privacy & Security → Accessibility**, turn on the running copy of p0code.
If it is missing, drag the app from the helper into the list or click its
icon to reveal it in Finder. Return to p0code and ask the agent to start
a new session. If p0code is already on but computer use still asks for
Accessibility, quit and reopen the app. Turning permission off blocks
further actions.

The floating bar shows the provider, app and current or last action.
Drag it out of the way or click **Stop** to revoke access. You can also
stop the session above the composer in the active thread. A separate
click-through pointer shows the target when the app reports its position.
You can keep using your mouse while a request waits for approval. The
target app itself may still change focus when a control is activated. Each press,
field replacement or scroll needs local confirmation. Stopping prevents
further actions. An action already sent to the app may still complete.
Access ends when the thread's turn ends or after 90 seconds of inactivity.

Every provider with p0code's MCP tools can request access, including
Claude, locally managed OpenCode 1.x and 2.x, and ACP agents. Delegated
threads request their own approval. Only one session can control the
desktop at a time. Agents that load tools on demand can search for
`computer_use`. If it's missing, connect to the environment hosted by
p0code Desktop. On macOS and Linux, a p0d child started by the desktop
app passes control requests to that app. A standalone service or a p0d
already running before the app starts has no such connection. Restart
the agent session if its tool list was cached before the upgrade. p0code
doesn't pass the thread's MCP credential to an external OpenCode server.

The work log shows each call as
**Use a desktop app**. A thread in Plan mode may start a session, take
snapshots and stop, but cannot press, fill or scroll until you switch it
back to Default mode.

For an outside agent such as OpenClaw, use the direct MCP connection above
if the client supports it. Only a directly connected full-access client can
request computer use. Full access grants other permissions across the
environment, so reserve it for trusted clients. Outside clients need fresh
approval for each snapshot and should call `stop` when done.

On Linux Wayland, run p0code Desktop and the target app in the same
graphical session with AT-SPI accessibility enabled. The compositor places
the approval and Stop windows. Use the control label in each prompt to
verify the target since there is no pointer overlay on Wayland.

This requires the local desktop backend and OS accessibility access.
The tool uses native accessibility controls. Apps that only draw pixels
or do not expose labeled controls may have limited support. It does not
provide screenshots, global keystrokes or arbitrary mouse coordinates.
To view or control another desktop client through a sharing panel, see
[Share a computer](./computer-sharing.md).
