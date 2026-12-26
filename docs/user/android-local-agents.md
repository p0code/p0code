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
6. To control this phone from another device, turn on **Allow relay setup**. This grants
   `relay:configure` to the host phone and leaves the server on loopback. Leave it off for
   same-phone use.
7. Tap **Start and connect**. The app starts `p0 serve --host 127.0.0.1 --port 3773` as a Termux
   task, mints a five-minute pairing code with `p0 auth pairing create`, and pairs with it.

## Start or stop a saved host

On the host phone, open **Settings → Environments** and select the saved local environment.
Use **Start or resume** after a reboot or if Android has stopped Termux. It checks the saved
environment ID against the Termux installation and the server on port 3773, then reconnects with
the saved credentials. If the IDs differ, check that the original Debian container still exists.
Use **Add environment** to pair a new installation separately.

**Stop local server** interrupts running agents, disconnects other devices and switches the
saved connection off. **Start or resume** switches it back on. Switching off the connection alone
leaves Termux running. The server also appears as a Termux task in its notification. Its log is
`$TMPDIR/p0-local.log` in Termux.

## Control a spare Android phone

1. Set up the spare phone as the host above. If it was paired without **Allow relay setup**,
   go back to **Add environment → Run agents on this phone → Set up**, turn that option on and
   pair once more. You can skip the installation command. Resuming alone keeps the original grant.
2. Get a private, one-time setup link from a [relay you trust](../operations/02_relay-setup.md#quick-start).
   On a Docker relay, run `docker compose exec relay p0relay connect` in the relay directory.
3. On the spare phone, open its connected environment in **Settings → Environments**. Under
   **Self-hosted relay**, choose **Set up remote access**. Paste the entire setup link, check the
   hostname and tap **Link relay**. You can also enter the relay HTTPS address and enrollment
   token separately. Only the host needs the enrollment token.
4. Wait for **Ready for remote access**. Check that the public HTTPS address opens from another
   network. Follow the [relay guidance](./remote-access.md#self-hosted-relay) for CAA records.
   You can leave port 3773 on loopback. You don't need to expose a port.
5. Under **Pair another device**, choose **Read only** to inspect work or **Operate** to run
   agents. Operate allows commands and file access. **Full access** also grants access management.
   Use a trusted device. Choose how long the one-time link should work, then **Create pairing link**.
6. On the controlling phone, open **Add environment** and scan the QR code. Alternatively, use
   **Share pairing link** and paste it into the other client. Keep it private. A port link only
   opens the forwarded service.

Keep the spare phone online with Termux running. Android can stop background tasks during sleep
or under memory pressure. Local execution still needs a compatible provider, which may send
prompts to a cloud service. Agents can access files and credentials available to Termux.

Use **Unlink relay** on the host to disconnect the tunnel. To revoke a paired device or an
unused pairing link, use **Sharing & access** in the web or desktop client. Pairing link expiry
doesn't revoke a session that already used it.

## Remove the local server

Stop the server, forget the environment in p0code, and revoke p0code's Termux command permission
in Android settings. If external commands were previously off, restore that setting in
`~/.termux/termux.properties` and run `termux-reload-settings`.

Back up projects and other data inside the Debian container before removing it.
`proot-distro remove p0code` permanently deletes the entire named container.
