# Terminal client (`p0tui`)

`p0tui` is a full-screen client for your terminal. It connects to a p0code backend (`p0d` or the `p0` server) the same way the desktop, web, and mobile apps do, so threads you start in one show up live in the others.

It covers the everyday chat loop (pick a project and thread, choose a model and permission mode, send messages, answer approvals and questions, interrupt, rename, archive) and lets you run many agents side by side from one sidebar.

## Build

`p0tui` is not bundled with the desktop app yet. With Go installed, run `apps/p0d/scripts/build.sh darwin/arm64` from the repository (or name your own `os/arch`). The binary is written to `apps/p0d/dist/<os>-<arch>/`.

## Sign in

On the machine running p0code, just run `p0tui`: it signs in by itself the way the desktop app does, as long as p0code is open.

To use another machine's p0code, create a pairing link on that host, either with `p0 pair` (add `--show-token` when its output is piped or captured) or in **Settings → Sharing & access**, then:

```sh
p0tui login 'https://host:3773/pair#token=…'
```

Quote the link: the shell would otherwise treat `#` as a comment. If the link needs approval, approve the device on the host and the sign-in finishes by itself. `p0tui logout` or `/logout` forgets the saved sign-ins, including other machines you switched to.

Set both `P0_URL` and `P0_TOKEN` to override the saved sign-in, which is handy for scripts and CI.

## Start

```sh
p0tui              # new thread in the project for this folder
p0tui -c           # continue that project's newest thread
p0tui --thread ID  # open a specific thread
```

If no project contains the current folder, run `/add` to add it. Paths are on the host, so `/add` only makes sense when `p0tui` runs on the same machine as the backend; otherwise pass the host's path, as in `/add ~/src/app`.

## Run many agents

Start as many threads as you like: each keeps working while you move on. The sidebar sorts threads the same way the desktop app does: pinned threads, then active ones, then the **Working**, **Snoozed**, **Hidden**, and **Settled** shelves at the bottom. Shelves start folded, but the thread you have open always stays in view. A snoozed thread comes back at its wake time, or sooner if it needs an approval, asks a new question, or fails. A hidden thread stays away until you bring it back. Subagents that are still running appear under their parent thread.

| Mark | Meaning                             |
| ---- | ----------------------------------- |
| ⠋    | Working                             |
| △    | Waiting on you (approval, question) |
| •    | Finished since you last looked      |
| ✗    | Failed                              |

The top of the sidebar counts working and waiting agents. When an agent in another thread finishes or starts waiting, a notice appears in the status line; `ctrl+x j` jumps to the next agent waiting on you, then to the next unread one. Read state is shared with your other devices.

Press `ctrl+x s` to move into the sidebar, then:

| Key              | Action                           |
| ---------------- | -------------------------------- |
| `↑` `↓`, `j` `k` | Move                             |
| `enter`          | Open the thread, or fold a shelf |
| `n`              | New thread in that project       |
| `p`              | Pin or unpin                     |
| `s`              | Settle or bring back             |
| `z`              | Snooze, or wake it now           |
| `h`              | Hide, or bring it back           |
| `u`              | Mark read or unread              |
| `x`              | Stop the agent                   |
| `a`              | Archive                          |
| `esc`            | Back to the input                |

You can also click a thread. `alt+↑` and `alt+↓` step through threads without leaving the input. The sidebar shows by default in windows at least 90 columns wide; `ctrl+x b` hides or shows it.

## Keys

| Key                       | Action                                    |
| ------------------------- | ----------------------------------------- |
| `enter`                   | Send                                      |
| `shift+enter` / `ctrl+j`  | New line                                  |
| `tab`                     | Toggle plan mode                          |
| `esc` `esc`               | Interrupt the running turn                |
| `ctrl+p`                  | Command palette                           |
| `ctrl+x` then `n` `l` `p` | New thread, threads, projects             |
| `ctrl+x` then `m` `r`     | Model, permission mode                    |
| `ctrl+x` then `t` `d`     | Show reasoning, show full tool output     |
| `ctrl+x` then `a` `e`     | Archive, rename                           |
| `ctrl+x` then `s` `j` `b` | Sidebar, next agent waiting, hide sidebar |
| `ctrl+x` then `u` `,` `o` | Usage, settings, other machines           |
| `pgup` `pgdown`, wheel    | Scroll                                    |
| `ctrl+c`                  | Clear the input; quit when it is empty    |

Type `/` for slash commands. In the thread list press `ctrl+a` to archive; `/archived` lists archived threads, where `ctrl+a` restores one.

## Approvals and questions

When the agent asks for permission or has a question, the input box turns into the request. Pick an option with the arrow keys and `enter`, or press its number. A permission request starts with nothing picked and ignores keys for a second, so a message you were typing cannot answer it. If a request is too long for the screen, read it with `pgup` and `pgdn`; you can deny it at any time, but only allow it once you have reached the end. For multi-select questions, `space` toggles options. Choose **Type your own answer** to reply in your own words, and `esc` dismisses a question.

## Usage and settings

The status line shows how full the open thread's context window is. `ctrl+x u` shows each provider's rate limits, what this project and thread have cost, and spend and tokens by model over the past 30 days.

`ctrl+x ,` opens the everyday settings: default model and permission mode, where new threads run, when idle threads settle, usage-limit handling, and which features are on. Changes apply to the whole environment, so your other devices pick them up too.

## Other machines

`ctrl+x o` lists the machine you're on, machines you've opened before, and the environments this one links to. Pick a linked environment to sign in there without a pairing code; p0tui remembers it for next time. To forget a machine you signed in to, highlight it and press `ctrl+d`. Expired sign-ins are dropped from the list; pick the linked environment again to renew one. If a link doesn't have full access, pair with that machine directly with `p0tui login`.

## Not in the terminal client yet

Attachments, diff review, worktree threads, terminals, previews, and the rest of Settings stay in the desktop, web, and mobile apps.
