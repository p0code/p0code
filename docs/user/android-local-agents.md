# Run agents on an Android phone

Experimental. The Android app can start a p0code server on the phone itself and connect to it,
so agents run on the phone instead of on a computer. The server and agents run inside
[Termux](https://github.com/termux/termux-app), in a Debian system from `proot-distro`. The app
never runs agent code in its own sandbox.

## Set up

1. Install Termux from its GitHub releases or F-Droid.
2. In the app, open **Add environment**, then **Run agents on this phone** → **Set up**.
3. Tap **Copy setup**, paste it into Termux, and let it finish. It installs `proot-distro` and
   Debian, installs `p0` in Debian with the [install script](./install.md#command-line), and adds
   `allow-external-apps=true` to `~/.termux/termux.properties` for apps with Termux command permission.
4. Install and sign in to a provider inside Debian: run `proot-distro login p0code` in Termux.
5. Back in the app, tap **Allow Termux commands** and accept Android's permission prompt.
6. Tap **Start and connect**. The app starts `p0 serve --host 127.0.0.1 --port 3773` as a Termux
   task, mints a five-minute pairing code with `p0 auth pairing create`, and pairs with it.

## Lifecycle

The server is a Termux task, listed in Termux's notification. **Stop local server** stops it, as
does **Exit** in that notification. Its log is `$TMPDIR/p0-local.log` in Termux. The server only
listens on the phone's loopback address, and other apps on the phone still need a pairing code.

Android can stop background tasks during sleep or under memory pressure. Reopen Termux and use
**Start and connect** again if needed. Local execution still needs a compatible provider, which
may send prompts to a cloud service. Agents can access files and credentials available to Termux.

## Remove the local server

Stop the server, forget the environment in p0code, and revoke p0code's Termux command permission
in Android settings. If external commands were previously off, restore that setting in
`~/.termux/termux.properties` and run `termux-reload-settings`.

Back up projects and other data inside the Debian container before removing it.
`proot-distro remove p0code` permanently deletes the entire named container.
