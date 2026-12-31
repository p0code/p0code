# Self-hosted relay

The relay ([`apps/relay`](../../apps/relay)) lets an environment behind NAT be reached at a public
HTTPS origin with TLS terminating on the environment. There are no cloud accounts: the relay is a pipe
that routes raw TCP by TLS SNI, and the environment's own auth (pairing, scoped sessions, guest
links) is the only authority. Setup lives in the [relay runbook](../operations/02_relay-setup.md).

## Account pairing

**Allow account pairing** lets a machine trust its relay as a pairing authority,
including in TLS passthrough mode. The relay can request access on its own.
New enrollments default to allowing this even when the client omits the switch.
The CLI offers `--manual-pairing`. Re-enrolling the same relay URL and slug without
a choice preserves manual pairing. An upgrade alone grants no access. On the first
authenticated connection after enrollment, the machine pins the account reported
by the relay. A password login must also match the submitted username. A missing
or mismatched account leaves pairing disabled.

Pairing uses negotiated control messages on authenticated tunnels. Visitor traffic stays
inside binary streams. The relay checks the active account, keys and tunnel ownership
before and after forwarding a request. The target checks its saved grant and, for a peer,
the expected environment ID. It issues a short-lived single-use credential through normal
client auth. A portal account receives it in a URL fragment only after an origin-checked
sign-in or open action. An operator login cannot request a credential.

Clients that negotiate peer updates receive a directory with the account's enrolled,
online and pairable machine slugs. The relay sends a `PEERS` control frame when this
directory changes. Older tunnels use the original snapshot. The directory gives no
session access. Background joins require local opt-in for the current session and relay
account. Each join checks the source enrollment and target eligibility and uses the
same single-use pairing flow as a manual connection.

## TLS and certificate issuance trust

- **TLS passthrough (default).** The relay's `:443` listener reads only the ClientHello SNI and pipes the
  untouched bytes over the environment's tunnel. TLS terminates inside the environment
  ([`packages/relay-tunnel`](../../packages/relay-tunnel)), which owns its private keys and
  certificates. Traffic stays private against a compromised relay without DNS control only when
  certificate issuance is pinned to the environment ACME account using CAA (RFC 8657).
- **Behind-proxy mode (`--behind-proxy` / `RELAY_BEHIND_PROXY=1`).** For self-hosted relays behind
  an operator-owned TLS-terminating reverse proxy (such as NPMplus, Caddy, or Traefik), the relay
  accepts plain HTTP/WebSocket on one port, routes environment hosts over `kind: "http-proxy"`
  streams, and advertises `"behind-proxy"` during enrollment and tunnel auth. Environments opt in
  only at link time (`LinkState.behindProxy`), so a compromised E2E relay cannot downgrade an
  existing E2E link to plaintext. The relay writes `Connection: close` on every reply that
  is not an upgrade, so a reverse proxy cannot reuse one backend socket across different `Host`
  headers. Asking for it in the request is not enough: the environment is untrusted and may ignore it.
- **Certificates come from ACME HTTP-01 through the tunnel.** `:80` forwards only
  `/.well-known/acme-challenge/*` by Host to the owning environment, so the environment proves
  control of its own hostname without giving the relay a key or a DNS credential. HTTP-01 alone
  also lets a hostile relay issue another certificate. Add the exact CAA records from relay status
  for the environment and each exposed port; port hosts are siblings, so a slug record does not
  protect them. Use `CAA 0 issue "letsencrypt.org; accounturi=<account URI>; validationmethods=http-01"`.
  The account URI persists with the account key. Publish the pin after account registration and
  before relying on the relay; preserve it across renewals. A DNS operator can remove CAA and
  mis-issue a certificate (visible in Certificate Transparency). Self-operation avoids a third party.
- **Clients need nothing special.** Because the environment presents a publicly trusted certificate
  for `<slug>.<relay-host>`, the stock mobile app, hosted web, and any browser pair and connect
  with the normal pairing URL (`<public origin>/pair#token=…`). Never add a relay-specific client
  protocol; that would break the stock clients.
- **No push.** Push notifications to the store builds need the upstream APNs/FCM keys, so they are
  not available through a self-hosted relay. The opt-in [T3 Connect bridge](18_plugins.md) plugin
  restores them through upstream T3 Connect, without its end-to-end guarantee.

## Enrollment and tunnel auth

- The relay operator mints one-time enrollment tokens (hashed at rest). Linking an environment
  registers its locally generated Ed25519 public key under a slug; every tunnel connection signs a
  fresh relay nonce bound to the relay host and slug, so a captured handshake cannot be replayed.
- A newer authenticated tunnel for a slug replaces the old one; revoking a slug closes its live
  tunnel. Nothing the relay holds is a credential on the environment.
- A revoked slug stays reserved for its old key. Saved clients trust the hostname, and whoever
  enrolls the slug can get a valid certificate for it. The operator can release it explicitly.

## Updating the relay from p0code

- A relay operator can issue a one-time code with `p0relay admin` or explicitly allow an account to
  generate update-only codes in the portal. Enrollment keys alone cannot authorize an update.
  The environment holds the session in memory and signs out at the end.
- The relay is exposed to the internet and stays unprivileged. It can only leave a file naming a
  version. A root-owned systemd unit reads that file as untrusted input and runs the installer that
  is already on disk, for an official release newer than the installed one. A compromised relay can
  therefore trigger a genuine upgrade, but not choose code, a URL or a downgrade.
- For pinned Compose releases on Linux, the optional [host helper](../user/relay-compose-updates.md)
  pulls the requested release and checks health before saving the new tag. Docker control stays on the host.
  Unmanaged installs report their version when available.

## Public origin is the routing truth

- The environment derives its `publicOrigin` from the relay link it is currently serving (or an
  explicit override for a user-managed reverse proxy). Pairing URLs, guest links, and forwarded
  ports use it. Only guest links can fall back to the [T3 Connect bridge](./18_plugins.md#unofficial-t3-connect-bridge).
- Guest links stay bound to the host they were minted for and are rechecked against the host the
  environment currently serves, so unlinking or changing the relay revokes them. Never trust the
  request `Host` header alone.
- The relay advertises the public tunnel domain, but the environment keeps the first one it sees and
  turns public tunnels off if it changes. A CAA pin covers only the operator's domain; on a domain
  of its own choosing a hostile relay could terminate TLS itself. Linking again accepts a new one.

## Forwarded ports

`<port>-<slug>.<relay-host>` routes to the same tunnel; the environment decides whether that port
is exposed and proxies HTTP/WebSocket to loopback only after auth: an environment session
(private) or a signed, expiring, revocable link token exchanged for a host-scoped cookie. The
server's own port is never forwardable. Unexposing revokes outstanding links.
