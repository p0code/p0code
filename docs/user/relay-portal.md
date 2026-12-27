# Relay portal

Open your relay’s HTTPS address and sign in with the relay account you used to [link your machines](./remote-access.md#link-or-unlink-a-relay).
You’ll see only the machines linked to that account. A machine linked without an account
still works through its own address and pairing link.

## Open a machine

Choose **Open** on an online machine. Its usual web app opens at
`https://<slug>.<relay-host>/`. If this browser hasn’t paired with the machine, use a
[pairing link from that machine](./remote-access.md#pair-through-the-relay).
Signing in to the relay doesn’t grant access to projects or threads.

**Online** means the machine has a connected relay tunnel. Choose **Refresh** to check again.
If the machine is offline, check that p0code is running and look under **Settings → Sharing & access → Self-hosted relay**.
If it’s online but won’t open, check DNS and certificates with `p0relay doctor` on the relay host.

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
