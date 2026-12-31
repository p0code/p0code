# Relay portal

Open your relay’s HTTPS address and sign in with the relay account you used to [link your machines](./remote-access.md#link-or-unlink-a-relay).
You’ll see only the machines linked to that account. A machine linked without an account
still works through its own address and pairing link.

## Open your devices

Signing in opens the regular p0code app on an online machine, preferring one that allows
account pairing. **Devices** lists your current machine and saved environments first.
Choose **Open** to start working on a connected machine. Under **Available to connect**,
choose **Connect** to add a machine to this workspace.

Expand **Unavailable** to see offline devices and relay addresses that didn't answer.
An address can belong to a machine you already use through another connection.

**Relay account** takes you back to `/portal` to switch the machine hosting the workspace
or sign out. If all machines are offline, the relay shows that list until one comes online.
An online tunnel doesn't guarantee that the app can respond. If a machine drops behind
a reverse proxy, try **Retry** or **Choose another machine**. If the proxy itself can't
reach the relay, check its upstream address and the relay's `/healthz` endpoint.

## Use one workspace

In the web or desktop app, open **Devices** and turn on **Connect all relay machines**.
Machines on the same account that [allow account pairing](#connect-without-typing-codes)
join the sidebar as they come online. If your active profile excludes a machine, select
**Connect** in **Devices** to add it to that profile. Background pairing leaves your
profiles unchanged. You can close Devices and keep working. Update the
relay and p0code if you don't see the switch.

This choice applies to the current app session and relay account. Existing connections
keep their settings, including disabled machines. Removing a machine keeps it out until
you connect it manually or turn the switch off and back on. Turning off the switch
leaves saved connections in place.

When you choose a workspace host through **Relay account**, the relay remembers it for
30 days in this browser. If the host is offline, the relay picks another online machine.
Signing out clears the preference.

## Connect without typing codes

**Allow account pairing** starts on when you link a new machine to a relay account.
Existing links keep their setting. On the machine you want to connect to, open
**Settings → Sharing & access → Self-hosted relay**. The switch sits below the connection
checks. Changing it reconnects the tunnel.

If the switch is missing or unavailable, update both the relay and p0code. Check that
the machine is connected to a relay account and that your session can configure the relay.
An accountless setup link still requires manual pairing.

Only enable this if you trust the relay operator, its proxy and every machine on your account.
Anyone who controls them can get a regular paired session, including access to files and
commands. Turning this off stops new pairing requests. Revoke existing sessions separately
in **Sharing & access**.

Without permission, new clients need a [pairing link](./remote-access.md#pair-through-the-relay)
or a code unless a full-access environment link can pair them. A saved session still works.

## Manage the relay

Operators can see every relay account and machine, including machines linked without an account.
Even an account named `admin` needs a separate operator code.

1. On the relay host, run `p0relay admin`. With Docker Compose, run `docker compose exec relay p0relay admin` in the relay directory.
2. Open `/portal/operator` on your relay’s address, or choose **Operator sign-in** on the sign-in page,
   and paste the private code. This replaces any account session in the same browser.
   It works once within five minutes. Keep it separate from machine setup and pairing links.
3. To disconnect a machine, expand **Revoke access** and confirm its name. This closes its
   relay tunnel and reserves the address for the same machine key. To restore access, link
   the machine again. Revoking a relay connection leaves the machine’s paired devices intact.

Use the [relay CLI](../../apps/relay/README.md#accounts) to add or remove accounts and change passwords.
Portal sessions expire after 15 minutes. **Sign out** ends the portal session immediately.
Sign out separately on each machine you opened if you’re using a shared browser.

## Let p0code update the relay

Turn on updates from **Review updates** once on the relay host. For Docker, follow
[Compose updates](./relay-compose-updates.md). On Debian or Proxmox, run the following
as root, replacing `v1.2.3` with the [release](https://github.com/p0code/p0code/releases) to install.

```sh
RELAY_APP_UPDATES=1 P0CODE_REF=v1.2.3 bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install-debian.sh)"
```

Your settings, accounts and linked machines stay. To turn this off again on Debian or
Proxmox, run the same command with `RELAY_APP_UPDATES=0`.

### Get update codes without returning to the shell

1. Once, use [Operator sign-in](#manage-the-relay). Under **Accounts**, choose
   **Allow updates** beside a trusted account. Sign out of the operator portal.
2. Whenever you want to update, sign in to your relay’s address with that account. Under **Relay updates**,
   choose **Generate update code**. This step does not install anything.
3. Paste the private code into [Review updates](./updating.md#update-your-relay) within five
   minutes. It allows one update attempt. Generating a new code cancels any unused one.
   Updating briefly disconnects everyone using the relay.

The account can still see only its own machines. An update code cannot sign in as an operator
or link a machine. Operators can continue using a fresh `p0relay admin` code for each update.

To remove permission, sign in as an operator and choose **Revoke updates**. Unused codes and
active update sessions stop working immediately. An update already accepted continues on the host.
Changing a password also invalidates issued codes and sessions but leaves the permission in place.
