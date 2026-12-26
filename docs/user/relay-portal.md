# Relay portal

Open your relay’s HTTPS address and choose **Open portal**, or go directly to `/portal`.
Sign in with the relay account you used to [link your machines](./remote-access.md#link-or-unlink-a-relay).
You’ll see only the machines linked to that account. A machine linked without an account
still works through its own address and pairing link.

## Open a machine

Choose **Open p0code** on an online machine. Its usual web app opens in a new tab at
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
2. Sign out of the portal if needed. Choose **Operator sign-in** and paste the private code.
   It works once within five minutes. Keep it separate from machine setup and pairing links.
3. To disconnect a machine, expand **Revoke access** and confirm its name. This closes its
   relay tunnel and reserves the address for the same machine key. To restore access, link
   the machine again. Revoking a relay connection leaves the machine’s paired devices intact.

Use the [relay CLI](../../apps/relay/README.md#accounts) to add or remove accounts and change passwords.
Portal sessions expire after 15 minutes. **Sign out** ends the portal session immediately.
Sign out separately on each machine you opened if you’re using a shared browser.
