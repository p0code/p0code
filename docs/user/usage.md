# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, pooled subscription quotas, and p0code home storage across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+f` (Search models or accounts), `mod+Shift+1/2/3/4/5` (24h / 7d / 30d / 90d / 365d), `Esc` (back). On macOS, screenshot shortcuts can intercept `Cmd+Shift+3/4/5`. Use the period selector or assign different shortcuts in **Settings → Keybindings**.

## Wrapped 2026

Open **Wrapped 2026** in the command palette or enter `/wrapped` in a thread. The story needs 20
prompts. It covers January 1 through December 21, 2026 UTC. Comparisons use T3 Code's published
30-day figures ending December 22. Those figures ship with the app. Viewing the report does not
submit your activity to T3 Code.

Connect the machines you want to include. A machine that is offline or denies history access may
leave gaps. Usage permissions control whether other coding tools contribute to cost estimates.
Review the card before you share it. **Year in review** still offers the previous report on web
and desktop.

## Understand your usage

Cache savings show **Unavailable** when no cached input has a known price. **Partial** covers only the cached input with known prices. A published cache rate equal to the input rate gives zero savings.

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access**: p0code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: The **365 days** view includes a full year of transcripts still on disk. Servers keep usage from deleted transcripts and fetch Cursor account history for **92 days** by default. To include a year of those sources, set `usageHistoryRetentionDays` to `367` or `"unlimited"` in `<t3-home>/userdata/settings.json`. Cursor refetches the older months after you raise it; usage from transcripts that were deleted and already pruned does not come back.
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

OpenCode reads its SQLite database and older JSON history. Antigravity reads local conversation
databases, including T3-managed profiles. Set `OPENCODE_DATA_DIR` or `ANTIGRAVITY_DATA_DIR` on the
server to read a different data directory; comma-separated paths read multiple directories.

Cursor reads account usage from Cursor's API for the account you signed in with in T3 or set as
`CURSOR_API_KEY`. This includes headless T3 sessions and desktop usage across machines; the same
account counts once across connected environments. T3 does not estimate missing tokens from
conversation text.

Usage includes each configured account's history, including disabled accounts. Custom homes follow
the account's home setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GROK_HOME` environment
variable. Pi reads `~/.pi/agent/sessions`, or the `sessions` directory under
`PI_CODING_AGENT_DIR`. Set `PI_CODING_AGENT_SESSION_DIR` to read a different session directory.
To include sessions saved through `--session-dir` or Pi's `sessionDir` setting, set this environment
variable to the same directory. Pi includes recorded tool and summary costs under `Tools/summaries`.
Muse Code reads native session history, including child sessions, from the home reported by the
configured Muse CLI. Its environment settings, including `XDG_DATA_HOME`, apply. Models without
known prices still contribute tokens and appear as unpriced; set custom prices to estimate their cost.
Use absolute paths or `~/` paths in the account's environment settings; relative environment paths
depend on each project's working directory and cannot be reliably discovered by Usage. Accounts
sharing a history directory count once.

The server saves its first hostname in `<T3 home>/usage-host-id`, so a recreated container keeps
its usage identity when T3 home is persisted. Set `T3CODE_HOST_ID` to choose the identity
explicitly.

When your app and server support different providers, usage totals may cover only the providers
your app understands. Update the app to include newly supported providers.

On web and desktop, use the environment dropdown to filter costs, tokens, and limits. All
environments are selected by default. The dropdown shows which environments are still scanning;
results appear as each one responds, and figures still updating are dimmed. Cursor shows its last
saved totals first, then updates them when Cursor's API responds.

If recent work is missing or a new model shows no cost, refresh to rescan session history and
update model pricing.

Under **Breakdown → Model** on web and desktop, use **Search models** (or press `mod+f` on Cost or
Tokens) to filter the list by model name or OpenCode upstream provider; matching rows keep their
overall rank and share bar. OpenCode models list their upstream providers below the model name on
web, desktop, and mobile. Selecting an OpenCode model on web or desktop shows its upstream provider
in the model dialog, or a per-provider cost and token breakdown when the same model was used through
more than one upstream provider.

## Inspect individual chats

On web and desktop, choose **Details** in Usage to inspect recorded chat usage by UTC day,
thread, account, and model. Filter by project, provider or account, model, and an inclusive date
range of up to a year. Text filters match part of a name, ignoring case.

Select **Cost** in any table to see each selected environment’s most expensive rows first.
Select the same heading again to reverse the order. Sorting by any column returns all tables
to their first page. You can then page through each environment independently. Filtered totals
cover every matching row in that environment, including rows on other pages.

Select a row or **Details** beside its title to inspect the thread across all models and accounts
for those dates. Select the thread title to open the conversation. These are list-price estimates
from recorded turn counts, with the original model IDs; provider history outside p0code chats
remains in the overview. Unknown prices are excluded from costs and marked as unpriced.
Reasoning tokens are part of output tokens, so do not add them again.

## Set custom model prices

On web or desktop, open the environment dropdown on **Usage**, then choose **Model prices** to add,
edit, or reset a model's estimated price. **Apply to** starts with your current Usage filter;
choose all environments or select individual destinations. Enter the exact model ID and USD
rates per million input and output tokens. You can enter any model ID, including models
without public pricing. When a model on **Usage** has no known price, select it under
**Breakdown** and choose **Set price** to open this table with that model added.

Cache read and cache write rates are optional and use the input rate when blank. Enter `0` for
tokens that are free. Saved prices replace automatic pricing for all of that environment's
history and are shared with clients connected to it. When environments have different prices,
cells show **Mixed**. Edit rates directly in the table, then choose **Save changes** to apply all
edited rows. Untouched cells keep each environment's rate. Select one environment to inspect its
prices. **Reset to automatic** marks a model's override for removal when you save; you can undo
it before saving.

To count one model as another, such as a preview model under its released name, enter the target
model ID under **Map to**. The mapped model no longer appears on **Usage**: its tokens and cost
move to the target model and use the target's price. Clear **Map to** or reset the row to show
the model on its own again.

A model the price list does not name exactly, such as `wandb/deepseek-ai/DeepSeek-V4.1-Flash-1017`
on a custom endpoint, is estimated from a listed model of the same family: the same name without
its provider prefix or build number, or else the same major version and variant (DeepSeek V4
Flash). The estimate uses the model maker's price when listed, otherwise a typical reseller
price. A custom price or **Map to** always replaces it, and models without a version number are
never estimated.

**Context window** sets the model's limit in tokens (`128k` and `1m` work) for the composer's
context ring and the thread details card. OpenCode uses it in place of its own limit, which custom
endpoints often leave out. Without one, OpenCode borrows the limit of a listed model of the same
family when it can. Other providers report their own limits and ignore this setting.

Each destination reports whether the change saved. Offline or unavailable environments are
marked **Not saved**. Reconnect them and choose **Retry failed saves** to finish the same change
without writing again to environments that already saved. Changes are not queued after you close
the dialog.

## Show only some models

To count only some models, or to leave some out, add `usageModelFilter` to the server's
`settings.json` in its `userdata` directory, such as `~/.p0code/userdata/settings.json`:

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

## Track subscription limits

**Usage → Limits** pools every subscription account it can see per provider, so with several Codex
or Claude accounts across your enabled environments and hubs you read one number per window rather than a
list. Each window card shows how much of the pool is left. On web and desktop each account has
a separate bar labelled with its machine or hub. Account numbers match across windows.
When you have multiple accounts on web or desktop, press `mod+f` and type an account or machine
name. Totals reflect only matching accounts. Hidden email addresses stay out of search. Press
`Esc` in the search box to clear the filter.

Accounts are ordered by their next 5-hour refill, soonest
first. For an account with no weekly quota left, this is when its session becomes usable again.
The first available window is used when no account reports a 5-hour limit.
Accounts only show a bar for windows they report. When the provider reports reset times, the
card shows when the next reset lands. The hatched part of each bar shows how much quota
the reset restores. Tap a bar or account row for the account's plan,
where it is signed in, and its reset time. On web, you can hover too. Codex and Claude accounts
with banked reset credits show a ticket count and the **Use reset** action in the account details.
Claude resets are not available when the server runs on macOS, where Claude keeps its login in the
Keychain. On narrow screens, the bars stack so you can still read each countdown.

p0code identifies itself as `p0code` when it checks or redeems Claude reset credits and
when it requests Claude usage through a CLIProxyAPI hub. If Anthropic limits or refuses
these requests, reset credits or hub usage may be unavailable. This does not change how
you sign in to Claude or use a personal API key for agent requests.

The same account signed in on more than one environment, or reported by a hub as well, counts once
when the provider identifies it. Matching Antigravity percentages and reset times alone don’t
identify a login, so unrecognized accounts stay separate.
Filter with the environment dropdown to see what a single machine has.

When a Claude or Codex account has no overall weekly quota left, its pooled session contribution
shows 0% left. The next refill depends on both reset times: an exhausted session must also reset,
and a partly spent session may only regain its unused portion when the week resets. Missing or
stale reset times have no refill estimate; refresh Limits for a new reading. Claude's
model-specific weekly allowances keep their reported values.

Opening Limits checks the selected connected environments automatically. Each client waits at
least five minutes between automatic checks of an environment, including after a failed check.
If a window still looks stale, refresh Limits to re-check every provider and hub.

Pick `/usage-limits` from the composer's command menu, or send it as a message, to check the
current model's limits without leaving the conversation. The result opens above the composer and
closes when you dismiss it or send your next message. It uses the same snapshot as **Usage → Limits**, so it does not run the agent or refresh
anything. The command is offered only for providers that appear under **Usage → Limits**.

To keep them in view on web and desktop, turn on **Usage limits** in **Settings → Appearance → Thread details**, or right-click the thread details card.
The bottom of the thread details card then shows how much is left in each limit window of the
current provider account. Some windows, such as a weekly Opus limit, count only one model. Hover a
row to see when it resets and your pace. The card also shows the thread's context use against the
model's limit under **Context window**, whether or not Usage limits is on. A tick on the bar marks
where the provider compacts automatically, when it reports that point.

With **Usage limits** on, the card and the composer's context ring also show what the project and
this thread have cost, across every provider and model used in them. The figure is an estimate
from token counts at API list prices, so subscription plans show the API-equivalent cost rather
than what you pay. Models without a known price are left out and the total reads `~$X`. You can
add your own under **Usage → Model prices**.

OpenCode Go reports its session, weekly, and monthly allowance when OpenCode runs locally in
the environment. T3 cannot report limits for external OpenCode servers because their credentials
belong to the remote server. Limits need an OpenCode Go API key, or an OpenCode Console connected
in OpenCode with an API key. A Console browser sign-in alone does not report them. You can also add
your Go API key as `OPENCODE_API_KEY` in the OpenCode instance's **Environment variables**, then
refresh provider status. Cursor reports
its monthly allowance, including separate Auto and API usage, for `CURSOR_AUTH_TOKEN` when it is set,
otherwise for the account you signed in with in T3 or set as `CURSOR_API_KEY`.
Sign-in and API keys report limits only with Cursor's default API endpoint. If you configure a custom
Cursor endpoint, use an explicit `CURSOR_AUTH_TOKEN` for limits.

Grok reports the remaining subscription allowance and reset time for its current billing period
after signing in with `grok login`. Explicit `XAI_API_KEY` connections and custom authentication
or endpoint configurations do not report subscription limits.

Muse Code reports its session and weekly windows and its tier once the Muse CLI has run in a thread.
Until then it shows no limits. Readings are not kept across a server restart.

Antigravity reports separate 5-hour and weekly windows for Gemini models and for shared Claude and
GPT models on Google sign-ins through `agy usage`, which needs Antigravity 1.5.22 or newer,
including usage outside p0code. See
[Antigravity](./providers-antigravity.md#check-access-and-troubleshoot).

API-key accounts may not report subscription limits. This also applies to Claude connections
using a proxy through `ANTHROPIC_AUTH_TOKEN`.

### Auto-resume and pre-reset compaction

- **Resume when limit resets**: Turn on **Resume after usage limits** in
  **Settings → Threads → Usage limits** (off by default) to automatically continue limited threads
  once the provider reports a reset time. To override that default for a single thread before or
  after it hits a limit, toggle **Resume when limit resets** in the model picker (on mobile,
  **Resume automatically when limit resets** in the model sheet); turning it off also cancels a
  scheduled continuation. See [Inspect agent work](./thread-sidebar.md#inspect-agent-work) for
  snooze and cancellation details.
- **Auto-compact before a limit resets (Claude)**: Unless
  **Settings → Providers → Advanced → Compact idle threads** (default: **When you return**,
  overridable per Claude instance) is set to **Never**, p0code automatically compacts recently used,
  idle Claude threads over 200,000 tokens in the hour before a weekly or monthly limit resets while
  unused allowance remains, so returning to them spends less of the next window. A 5-hour window
  resetting on its own does not trigger this. See
  [Compact long conversations](./providers-claude.md#compact-long-conversations).

## Switch accounts with profiles

If you run several accounts of one provider, such as a personal and a company Claude account,
create profiles in **Settings → Providers → Account profiles** to order them. Environments start
with no profiles; choose **Add profile** to add one (the first profile becomes active) and drag an
account up to make it that profile's first choice.

In the desktop and web apps, switching profiles affects only the current window or tab.
Reloading keeps your choice. Profile definitions and project and thread assignments stay
shared. Workflows and agents running independently use the server's default profile.

New threads use the active profile's first account
that is not at its usage limit for the model you chose. Picking an account in the model picker
always wins. Once an environment has two or more profiles, switch profiles from the icons at the
bottom of the sidebar, the command palette (**Switch account profile**), `mod+alt+shift+p`, or
**Settings → Providers** on mobile.

Swipe horizontally with two fingers over the sidebar thread list to cycle through profiles.
Swiping past the last profile returns to the first. Horizontal scrolling inside a nested
list stays within that list.

Turn on **Profile shortcuts** in **Settings → Providers → Account profiles** to jump to
profiles 1–8 or use 9 for the last one. On macOS, hold Control with the number. On Windows
and Linux, hold Alt+Shift. Use Control+Shift on macOS or Alt+Shift elsewhere with the left
or right bracket to cycle. Terminal focus suspends these shortcuts. If macOS uses Control
with numbers for Spaces, rebind the keys in Settings.

On desktop, right-click a profile to edit it without switching, or edit it in
**Settings → Providers → Account profiles**. With three or more profiles, **…** or **+N**
lists every profile and offers **Manage profiles**. When you pick a hidden profile, it
appears in the third slot so the first two stay in place. Hover over an inactive profile
for its activity counts.

Profiles named Personal, School, or Work show an icon in the sidebar; other names show their
initials. When the sidebar is too narrow for every shortcut, one button shows the active profile
and opens the full list. If the tools beside the profiles run out of room, select **More**
(…) to find the remaining shortcuts, including Usage and Wrapped.

Select **Customize** (the sliders icon) at the bottom of the sidebar to choose which
shortcuts to show on this device. If the row is full, choose **More → Customize**.
You can also right-click a shortcut or change the list in
**Settings → General → Sidebar → Navigation entries**. Hiding **Settings** moves it
into **More**. Choose **Reset to default** in the shortcut menu to bring them all back.

With two or more profiles, profiles also separate projects and threads. Existing projects and
threads belong to your first profile until you move them; a new project belongs to the active
profile, and only that profile lists it and its threads. Right-click a project folder and pick
**Move to profile**, or set **Account profile** in the project's settings, to move a project.
A thread in a project follows its project, so right-clicking it offers **Move project to
profile** instead. **No project** stays available in every profile, and its threads can be moved
individually with **Move to profile**.

When a thread hits a usage limit, its notice offers **Continue on** the profile's next account.
Turn on **Switch accounts at usage limits** for a profile to do that without asking; switching
takes priority over waiting for the reset. The new account receives the conversation as a
handoff, because accounts do not share sessions. A thread set not to resume after limits stays put.

## Connect a CLIProxyAPI hub

To see pooled accounts, open **Settings → Providers → Usage providers → Add hub**. Choose the
environment that will connect to the hub and enter its URL and management key.

The hub's Codex, Claude and xAI (shown as Grok) accounts appear under **Usage → Limits**;
accounts for other providers, including Antigravity, are not read. Codex accounts show banked reset credits; select an
account and choose **Use reset** to redeem one. No hub plugin is required.

This connection supplies usage information; configure
the provider separately to send agent requests through the hub. A thread uses the hub's limits and
reset times only when its provider's endpoint has the same address as the hub, for example
`http://127.0.0.1:8317` for both. Remove the hub from the same settings section when you no longer
need it.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

Set `kind` to `session`, `weekly`, `monthly`, or `other`. Use a percentage from 0 to 100 and
omit `resetsAt` when the reset time is unknown. Your quota server handles the upstream provider
credentials and APIs. Set the optional `providerInstanceId` to the exact instance ID configured for that environment
in **Settings → Providers**. The account’s quota windows then appear in the
thread details usage card on web and desktop when that instance is selected. Accounts without
a binding still appear in **Usage → Limits**.

## Subscription usage widget

Add **Subscription usage** from your iOS or Android widget gallery to see remaining Codex and
Claude quotas. Tap it to open **Usage → Limits**; on Android this works while T3 is running in
the background, otherwise open the app from the launcher. On iOS, use **Edit Widget** to choose
Session, Weekly, or both for each provider. Reopen T3 to refresh expired readings.

## Inspect and clean up storage

On web and desktop, the bottom of **Usage** shows a **Storage** section for each selected connected
environment when your client has **View diagnostics and usage** (`diagnostics:read`) permission.
Choose **Measure storage** (or **Refresh** after measuring) to total that machine's p0code home
folder across **User data**, **Worktrees and scratch**, **Tools**, **Caches**, and **Other**.

Clients with **Change environment settings** (`settings:write`) permission can also choose
**Purge agent cache and dependencies** when reclaimable files are found. After you confirm, p0code
removes unused cached npm downloads and verified device tool installations (`agent-device` and
`expo-device-hub`), then measures storage again. Cleanup is paused while threads are active on that
machine and skips anything currently in use or inside a registered project or Git repository. For
automatic worktree, browser capture, and log retention, see
[Storage cleanup](./project-settings.md#storage-cleanup).

## Let agents read usage

Agents running in p0code can answer questions like "which chat cost the most this week?" or "how much of my Claude weekly limit is left?" on their own. They look up the `p0` API with tool search, then run one short script with the `p0_code` tool that reads your account limits and the spend of the current chat, its project, or all chats. Costs are estimates at API list prices, whatever your subscription is. The thread must be in Full access and Default mode, because the script runs on your machine.

## Keyboard shortcuts

On web and desktop, open Usage from the command palette. While on Usage,
press `C`, `T`, or `L` for Cost, Tokens, or Limits while not typing in a field.
On Cost or Tokens, press `Ctrl+F` (`Cmd+F` on macOS) to switch to the model breakdown and focus
**Search models**.
Use `Ctrl+Shift+1/2/3/4/5` (`Cmd+Shift+1/2/3/4/5` on macOS) for the past
24 hours, 7 days, 30 days, 90 days, or 365 days. Period shortcuts do nothing on Limits.
Press `Escape` to return to the previous page. Customize these shortcuts in
**Settings → Keybindings**.

## Apply expiring reset credits automatically

**Settings → Labs → Auto reset applier** is off by default. Turn it on for the machine that manages your accounts. Changing it requires permission to manage providers. A reset spends a credit without asking again and cannot be undone.

Keep that machine’s p0code server running. If the desktop app hosts it, keep the app open. The Usage page and other clients can close. The server checks reported credits about every 30 seconds and tries to apply a pass only during its final five minutes, before it expires.

- Direct Codex and Claude accounts need **Usage access** enabled in the account’s provider settings. The server refreshes the account and verifies the specific pass before redemption.
- Enabled CLI Proxy connections can redeem named Codex credits through the hub. A matching hub account takes priority so a successful reset can also clear its routing cooldown.
- Credits without a known expiry or a specific pass ID stay manual. A sleeping or disconnected machine, missing usage data, or a provider refusal can prevent a reset.

The server remembers attempts until expiry while it stays running. If the same account is connected on several machines, enable the feature on just one. You can still use **Usage → Limits** to apply credits manually.
