# Updating p0code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update the desktop app

The desktop app checks for releases on its update track once a day. Open
**Settings → About** to check now, review the release notes and download size,
and download an update. **Install** restarts the app and its embedded server;
finish running tasks first. You can dismiss the sidebar notice and return later.

On macOS, install p0code in a writable Applications folder before updating.
Downloads are checked against the release checksum, and the new app must use
the same signing certificate as the installed app. If either check fails, the
current app stays in place. A changed signing certificate requires a manual
installation from the release page.

On Fedora, an RPM update can ask for administrator approval each time. Approve
it in your desktop's system dialog. If you cancel, you can retry from
**Settings → About**. If p0code reports that the installer is still running,
finish or dismiss the prompt and wait for the installer to exit before
restarting p0code to check the version.

If no prompt appears or the update needs additional dependencies, open the
[release RPM](https://github.com/p0code/p0code/releases) in your software
manager. For updates without administrator approval, use the AppImage from
the release page and keep it in a folder you can write to.

## Choose what to update

Open **Update** at the bottom of the sidebar on web or desktop. In **Review updates**, clear a machine to leave it alone for this run. Expand your selection by checking individual providers, plugins, p0code servers or deploy servers. To update just one provider without restarting p0code, leave only that provider checked.

For a plugin-only update, select the plugin on each machine you want to update
and clear the other items. Click **Update** once. The server checks the exact
shop release you reviewed. A change to permissions, external services, sign-in
or HTTP routes requires [a separate review](./plugins.md#update-roll-back-or-remove).
Updating a plugin alone does not restart the desktop app.

A connected T3 Code server can appear alongside your p0code machines. Its row
says **T3 Code**. Each T3 Code server checks its own registry for a newer
release on its current track and runs its own updater. A T3 Code desktop app
uses its own desktop feed. Switching the p0code release track leaves these
servers alone. Offline machines and older servers that cannot check releases
are skipped.

The desktop app and its embedded server restart together. Check the selected version and interruption warning before continuing. Machines you skip can be updated later.

A shared deploy server appears once under **Deploy servers**. The machine
name below its address shows which connection sends the update request.
If two machines can update the same host, p0code uses the first eligible
connection. The deploy server checkbox counts toward that machine's selection,
so the machine can show a dash even when **Desktop app** is unchecked.
A skipped or failed deploy server does not stop the other updates.

While it runs, the button widens to show progress. It names a machine that is
taking longer than usual, and offers **Retry** for a p0code server that failed. Click
it to see every machine. If selected, the desktop app restarts once each selected server has started
its own restart, after a short countdown. Choose **Later** to keep working and
restart from the update button when you are ready. A server still restarting
finishes on its own, and the button keeps showing it after the desktop app
restarts.

Each server checks that it can install the release before it restarts. If the
release is not available to a server yet, its update fails, the server keeps
running, and you can retry. The confirmation lists each machine it skips and
why, such as a machine that is offline or needs a manual update. Use
**Settings → Environments** for those.

### Wait for running threads

When a machine has threads at work, turn on **Update when idle** next to it in **Review updates**.
Its provider and plugin updates still install right away, but p0code does not restart until every thread there
has finished, including threads that wait for your answer or for work they started. The desktop app
waits for every server it hosts, and for any other machine that is still waiting.

The hourglass at the bottom of the sidebar lists the updates that are waiting and what each one waits
for. Select **Cancel** to drop one. To stop waiting and update now, open **Review updates** again and
turn **Update when idle** off.

Before it restarts a machine, p0code checks again that the machine is connected and idle, that you
still have permission, and that the update you reviewed still applies. If a thread starts while the
release downloads, the update usually goes back to waiting. Older servers and remote desktop apps
download and restart in one step, so a thread that starts during that step can still be interrupted.

Keep p0code open: quitting or reloading it drops the updates that are waiting.

If a desktop app restarts on its old version, p0code tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to retry.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue threads after restarts**
below.

## Update your relay

**Review updates** also lists the self-hosted relay your machines use, with its current and new
version. It is never selected for you, because every machine on that relay disconnects while it
restarts.

1. Select the relay.
2. Follow **Get an update code from the relay portal**. Sign in with an account that has update
   permission and select **Generate update code**. Paste it in Review updates within five minutes.
   Operators can also run `p0relay admin` on the relay host. Each code works once.
3. Choose **Update**. The relay goes first, and the other updates start once your machines are back.

If the new release does not start, the relay goes back to the one it had. Each new attempt needs a
new code.

A relay marked **Update this relay on its host** needs a one-time setup. For Docker, see
[Compose updates](./relay-compose-updates.md). For a Debian or Proxmox relay, see
[Let p0code update the relay](./relay-portal.md#let-p0code-update-the-relay). The mobile app does
not update relays.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track**. p0code shows each
connected machine it will move and each one it skips, then moves them in one
step. Remote servers install the latest release on the new track. Remote desktop
apps reinstall on the new track. This app reinstalls last. Your threads,
settings, and data stay.

A background service cannot move to an older release remotely. When Stable is
older than its Nightly, run `p0 update --channel stable --allow-downgrade` on
that machine.

A switch is blocked for a machine whose database already has changes the
target release does not support, or when p0code cannot confirm that it does.
The dialog says why: update a machine on its current track first when its
release is too old to check, or wait until the target track includes the
changes. A Mac running the desktop app must switch on that Mac.

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server manually

**Settings → Maintenance → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
p0code must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread that finished its turn to wait on a subagent, a background task, a Claude
monitor or `sleep` timer, or a command or other monitor the agent said it was waiting on is woken and told that this work
stopped. Other background shells and monitors, such as a dev server and its
watchdog, do not wake it; the thread learns about them with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three consecutive crash recoveries
of an unfinished turn, the thread waits for your next message, even when crashes
are more than five minutes apart. A completed turn or a planned shutdown resets
that limit.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  p0code on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command on the named host to update the detected global npm install or installed `p0` command, then restart the server with your usual options.                                         |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `p0` command.                       |

On the host, run:

```sh
p0 update <client-version>
```

Replace `<client-version>` with the version shown in the notice. The command
asks before restarting the background service; if you decline, run
`p0 service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If you decline the restart for a background service installed by an older
release, the service can stay down after a crash or reboot until you run
`p0 service restart`.

If the host has no installed `p0`, install the client's version with
`curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/scripts/install.sh | T3CODE_VERSION=<client-version> sh`, then start it with the
same subcommand and options.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

Only one server can use a T3 home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

### macOS app does not reopen after an Alpha update

Updating an older **p0code (Alpha)** installation can replace it with
**p0code (Beta)** without reopening the app. Open **p0code (Beta)** from
Applications, or run:

```sh
open "/Applications/p0code (Beta).app"
```

If an old Dock shortcut no longer opens the app, remove it and add the Beta app
from Applications again.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, p0code shows a "p0code
could not start" window instead of the app. If a newer version is available,
choose **Update** to install it. If not, the window links to the last version
that started on your computer. Download and install it to go back. Use **Copy
details** to include the error in a bug report.

## Registries and proxies

Each server checks p0code releases, and providers installed with npm, through
its own npm, so the checks use npm's configured registry, authentication, and
proxy settings. Providers installed with Homebrew or pnpm check through those
tools.
Configure npm on the server's machine. If that registry cannot be reached, the
release shows as unavailable; p0code does not try the public registry instead.
Machines without npm check the public npm registry directly.

## Update providers

**Settings → Providers** shows provider updates for the selected environment.
**Update all** updates every outdated provider on every connected environment
at once. Hover it to see which providers it will update. A provider is left out
when any of its enabled, outdated instances offers only a manual update command,
or when its instances use different update commands, such as two instances that
run different CLI installs. Update those by hand, or point every instance of the
provider at the same CLI.

After a successful provider CLI update, p0code refreshes model discovery for
every enabled instance of that provider using its own configuration. Connected
clients receive the refreshed catalogs automatically. Provider update checks
must be enabled to download the latest p0code model catalog.

Provider updates do not restart running chats. An existing session can keep
using the previous CLI until it ends. If discovery fails, check the provider
status and refresh it again.

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
p0code downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **macOS Alpha → Beta**: Open `/Applications/T3 Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start**: Use the recovery window's **Update** button, install the linked last-working version, or **Copy details** for a bug report.
