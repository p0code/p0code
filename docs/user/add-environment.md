# Add an environment

Connect this app to p0code running on another machine. Open **Settings → Environments → Add
environment** on web or desktop.

To keep approved relay machines together in one sidebar, open **Devices** and
[connect all relay machines](./relay-portal.md#use-one-workspace).

## Pick one of your machines

**Your machines** lists the machines on your connected accounts that are reachable and not added
yet:

- **T3 Connect**: machines on the account your [T3 Connect bridge](./t3-connect-bridge.md) is
  signed in to. Some sign-ins can list machines but cannot pair them automatically. p0code
  can still use an existing full-access link or an approved self-hosted relay route to the
  same machine. If neither works, use a pairing code from the other machine.
- **Self-hosted relay**: other machines enrolled under the same
  [relay](./remote-access.md#self-hosted-relay) account as this one. Select one to connect. You can
  connect without a code when the other machine [allows account pairing](./relay-portal.md#connect-without-typing-codes),
  the default for new account links. An existing full-access [link](./remote-access.md#link-another-environment)
  also works. Otherwise, create a pairing code in **Settings → Sharing & access** there and enter it here.

The list uses the accounts of the environment this app runs on, and you need permission to manage
or view them. A machine that is off doesn't appear. Start it, then refresh the list. Relay machines
enrolled without an account can't see each other, so add those with a pairing link.

If your active profile limits which machines you can use, **Connect** asks before adding
a missing machine to that profile. Confirm to save the change and continue pairing. Cancel
to leave the profile unchanged. If you can’t edit the profile, switch to one that includes
the machine. Changing the relay switch on the other machine won’t change your profile.

p0code checks that the machine answering is the one you picked before it uses the pairing code.

## If your saved machines disappear after an update

Check for **Saved connections are locked** before pairing again. T3 Connect can list machines
while the desktop app is still waiting for access to your system keychain. Allow the keychain
prompt to load your saved connections. If you dismissed it, unlock the keychain, quit p0code
completely and reopen it. Signing in to T3 Connect again won't unlock local storage.

Connections added while storage is locked last only until you close the window.

## Other ways to connect

- **Pairing link**: create a link on the other machine in **Settings → Sharing & access**, or run
  `p0 pair` there, then paste the whole link.
- **Host and code**: enter the address and pairing code separately.
- **Tunnel or plugin**: paste a link that uses a tunnel's address. For
  [Cloudflare Tunnel](./cloudflare-tunnel.md), run `p0 pair --cloudflare` on the other machine.
  Cloudflare can read traffic through its tunnel.
- **SSH** (desktop app only): choose a host from your SSH config or type one. See
  [Desktop-managed SSH](./remote-access.md#desktop-managed-ssh).

A pairing link works once and gives access to that machine, so keep it private. To reach a machine
you already added at another address, use **Add route** on that machine instead.
