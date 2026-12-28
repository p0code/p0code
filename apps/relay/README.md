# hhh-relay

A self-hosted TCP relay for environment HTTPS and WebSocket traffic. By default TLS for environment hostnames terminates inside the environment. The relay owns only its control-host certificate. Protect environment traffic with the account-specific CAA records shown by relay status: HTTP-01 alone lets a hostile relay issue another certificate. A DNS operator can remove CAA; Certificate Transparency makes issuance visible. Self-operation avoids a third party. Environment login/pairing remains the environment's responsibility.

Open the relay HTTPS address in a browser and sign in with a relay account to [find and open your machines](../../docs/user/relay-portal.md). **Relay reachable** only confirms that this browser reached the relay. Use `/healthz` for monitoring.

Operators can run `p0relay admin` on the relay host for a one-time code, then use it at `/portal/operator` to review accounts and revoke machine enrollments.

The same code lets a p0code server update a Debian relay that was [set up for it](../../docs/operations/02_relay-setup.md#proxmox-or-debian-no-docker). `POST /_hhh/operator/session` trades the code for a 15-minute bearer session (`DELETE` ends it), and `/_hhh/operator/update` reports (`GET`) or requests (`POST {"version"}`) an update.

## Link a machine

If you use **Nginx Proxy Manager**, choose reverse-proxy mode and [configure one Proxy Host](../../docs/operations/02_relay-setup.md#sharing-an-ip-with-nginx-proxy-manager--npmplus) with WebSockets and a certificate for both the relay name and its wildcard. The proxy terminates TLS here. Keep the relay HTTP port private and use only a proxy and relay you trust.

From the Docker Compose directory, check the relay and create a private setup link.

```sh
docker compose exec relay p0relay doctor
docker compose exec relay p0relay connect
```

Paste the link into **Settings → Sharing & access → Self-hosted relay** on the machine running your agents. Confirm the hostname and select **Link relay**. Wait for **Relay tunnel working**, then open the machine URL from another network to verify public access. Use a separate pairing link to grant a device access.

The link works once within an hour. Generate a new one for each machine. With one active account, `connect` uses it automatically. With several accounts, add `--user alice`. Without accounts, the machine links without discovery.

## Discover deploy servers and environments

Set `RELAY_DEPLOY_SERVERS=https://deploy.example.org,https://build.example.org` on the relay to advertise up to 32 HTTPS panel origins to all enrolled clients. Use bare origins only. Never include a connection line or API token. Restart the relay after changing the list. The relay advertises addresses at tunnel connection time and does not proxy deploy traffic or grant access.

In **Settings → Deploy → Add → Your server**, select the panel and paste its full `p0s connect` link. **Bring your own** accepts an independent server.

In **Settings → Environments → Add → Remote link**, the relay offers up to 64 other machines enrolled under the same relay account. Select the machine to connect. On a trusted relay, the machine owner can [allow account pairing](../../docs/user/relay-portal.md#connect-without-typing-codes) to skip manual codes. Accountless enrollment has no directory. Reconnect the tunnel to refresh this list after enrolling another machine. Manual pairing works with older relays too.

## Run

For direct mode, point both `relay.yourdomain.com` and `*.relay.yourdomain.com` DNS A records at your VPS. Open TCP ports **80 and 443** directly to this process. Avoid an HTTP reverse proxy or a CDN that terminates environment TLS. HTTP-01 needs public port 80 even when using a custom ACME directory.

From the repository root (Node 26 and Vite+ installed):

```sh
vp install
RELAY_HOST=relay.yourdomain.com RELAY_ACME_EMAIL=you@example.com \
  node apps/relay/src/cli.ts serve
node apps/relay/src/cli.ts user add alice
node apps/relay/src/cli.ts connect --host relay.yourdomain.com
node apps/relay/src/cli.ts enroll
node apps/relay/src/cli.ts ls
node apps/relay/src/cli.ts revoke abcdef
node apps/relay/src/cli.ts block docs-abcdef
```

At the `user add` prompt, press Enter to generate a strong password or type and confirm at least 12 characters. Save the generated password privately. Scripts can set `P0_RELAY_USER_PASSWORD`. `enroll` prints a one-time token valid for one hour. Pass it privately to the environment. These admin commands access the same SQLite file as `serve`; use `--state` consistently. The relay observes revocations from another process within one second and closes live tunnels. Passwords are stored as salted scrypt hashes and tokens are SHA-256 hashed at rest; the database contains public keys, never environment private keys.

`node apps/relay/src/cli.ts doctor` checks DNS, ports 80/443 and the stored certificate and prints what to fix. `serve` refuses the `relay.example.com` placeholder, checks DNS before ordering, and retries a failed order with exponential backoff instead of exiting.

## Docker

From `apps/relay`, copy [`.env.example`](./.env.example) to `.env` if you have no existing configuration.
Set `RELAY_HOST` to your own DNS hostname, such as `relay.yourdomain.com`.
See [relay setup](../../docs/operations/02_relay-setup.md) for DNS and reverse proxy options.

Compose pulls the image from GHCR. If the image is unavailable, Compose builds from GitHub. The
`compose.build.yml` overlay builds from your local checkout.

```sh
[ -f .env ] || cp .env.example .env
# Edit .env and set RELAY_HOST before starting.
docker compose config -q
docker compose up -d
docker compose ps
docker compose exec relay p0relay user add alice
docker compose exec relay p0relay enroll
docker compose exec relay p0relay ls
docker compose exec relay p0relay revoke abcdef
docker compose exec relay p0relay doctor

# or build locally
docker compose -f docker-compose.yml -f compose.build.yml up -d --build
```

Keep `.env` alongside the Compose file for later commands.

## Accounts

Create accounts on the relay host. An environment can sign in with a username and password or use a setup link from `p0relay connect --user alice`.

```sh
node apps/relay/src/cli.ts user add alice
node apps/relay/src/cli.ts user passwd alice
node apps/relay/src/cli.ts user list
node apps/relay/src/cli.ts user rm alice
```

The app sends the password once to `POST /_hhh/auth/enroll` and keeps only the returned slug; the
password is never stored client-side. Re-linking the same environment key with the same account
returns the same slug. An environment key that belongs to another account, or a slug that is
already taken, is refused with `409`.

- `user rm <username>` deletes the account and revokes every environment it owns, closing their
  live tunnels. It invalidates unused setup links for the account. Accountless enrollments are untouched.
- `GET /_hhh/auth/config` answers `{ "signup": false, "password": true }` so the app knows whether
  to offer account login. Until an account exists, the auth endpoints answer `404`, like an
  unconfigured relay.
- Signup is **off by default**. Start with `--allow-signup` (or `RELAY_ALLOW_SIGNUP=1`) to enable
  `POST /_hhh/auth/register`; passwords still need 12+ characters. Registration is rate limited and
  answers the same way for an existing name, so it cannot be used to list accounts.
- Account and registration attempts are limited to 5 per minute per source IP (IPv6 shares a /64).
  Posts are capped at 8 KiB, and passwords or hashes are never logged.

The token path is unchanged: `enroll` plus `POST /_hhh/enroll` remains the advanced/automation
route for agents and CI.

| Flag                    | Environment variable        | Default                     |
| ----------------------- | --------------------------- | --------------------------- |
| `--host`                | `RELAY_HOST`                | required for serve          |
| `--state`               | `RELAY_STATE`               | `./relay-data/state.sqlite` |
| `--bind-host`           | `RELAY_BIND_HOST`           | `0.0.0.0`                   |
| `--tls-port`            | `RELAY_TLS_PORT`            | `443`                       |
| `--http-port`           | `RELAY_HTTP_PORT`           | `80`                        |
| `--cert-dir`            | `RELAY_CERT_DIR`            | `./relay-data/certs`        |
| `--cert`, `--key`       | `RELAY_CERT`, `RELAY_KEY`   | ACME when omitted           |
| `--email`               | `RELAY_ACME_EMAIL`          | optional ACME contact       |
| `--directory-url`       | `RELAY_ACME_DIRECTORY_URL`  | Let's Encrypt production    |
| `--max-streams`         | `RELAY_MAX_STREAMS`         | `128` per tunnel            |
| `--idle-timeout-ms`     | `RELAY_IDLE_TIMEOUT_MS`     | `120000` per stream         |
| `--public-hosts`        | `RELAY_PUBLIC_HOSTS=1`      | off                         |
| `--public-domain`       | `RELAY_PUBLIC_DOMAIN`       | none (names use `--host`)   |
| `--allow-signup`        | `RELAY_ALLOW_SIGNUP=1`      | off                         |
| `--proxy-protocol-from` | `RELAY_PROXY_PROTOCOL_FROM` | none; see the setup doc     |

BYO certificate/key paths are PEM files covering the relay's own hostname. Mount them in Docker and set `RELAY_CERT` and `RELAY_KEY`. For Let's Encrypt staging use `https://acme-staging-v02.api.letsencrypt.org/directory`. ACME certificates and private keys are saved atomically and renewed at two thirds of their lifetime. Preserve the data volume across restarts. Run only one `serve` process per state file.

## Public hosts

Off by default. With `--public-hosts` the relay also routes `<name>-<slug>` hostnames to the owning
environment, for public tunnels (a dev server, a file, a static folder). The environment decides
which names exist and holds their certificates; the relay keeps no registry and still never
decrypts. Names are 1–30 lowercase letters, digits and single hyphens, and not purely numeric
(numeric prefixes are forwarded ports).

`--public-domain usercontent.example` puts names on a separate domain:
`<name>-<slug>.usercontent.example`. Point `*.usercontent.example` at the relay too. Recommended:
tunnel pages run arbitrary JavaScript, and on a sibling of `<slug>.<relay>` they would be same-site
with the environment's own origin. With a public domain, names are routed only under it, and
`<slug>` and `<port>-<slug>` only under `--host`. It must not overlap `--host`.

Hosting public content is an abuse and phishing liability on a shared relay. Visitor connections
(every label but an environment's own `<slug>`) are capped per source IP (burst 100, 20 new
connections a second, 64 open; IPv6 clients share a /64). A visitor stream the environment has not
answered closes after 15s. Visitors are refused once a tunnel has `min(16, maxStreams/2)` streams
left, which stay free for the environment's own `<slug>`. `block <name-label>` refuses one public tunnel name (for example
`docs-abcdef`) and cuts its live connections within a second, without revoking the environment;
`unblock <name-label>` lifts it and `blocked` lists them. Bare `<slug>` and `<port>-<slug>` labels
cannot be blocked; use `revoke <slug>` to cut an environment's own host.

## Environment integration

Import explicit subpaths from `@t3tools/relay-tunnel`:

- `auth`: `generateEnvironmentKeyPair`, `enrollEnvironment`, Ed25519 helpers.
- `certificates`: `HttpChallengeStore`, `AcmeCertificateManager`, `acmeDirectories`.
- `client`: `RelayTunnelClient`.
- `mux`, `codec`, `sni`: standalone transport primitives.

Persist the environment keypair locally, enroll its public key with `enrollEnvironment("https://relay.example.com", token, publicKey)`, and retain the returned slug. Slugs are 6–32 lowercase letters/digits, starting with a letter. Re-enrollment cannot overwrite a reserved slug.

```ts
const challenges = new HttpChallengeStore();
const certificates = new AcmeCertificateManager({
  directory: "/environment-state/relay-certs",
  challenges,
  email: "you@example.com",
  // byo: { cert: "/certs/wildcard.pem", key: "/certs/wildcard.key" },
});
const tunnel = new RelayTunnelClient({
  relayUrl: "https://relay.example.com",
  slug,
  privateKey,
  challenges,
  getSecureContext: (hostname) => certificates.getSecureContext(hostname),
  allowLabel: (label) =>
    "port" in label ? exposedPorts.has(label.port) : publicTunnels.has(label.name),
  onSecureConnection: (socket, metadata) => {
    // The integrator must enforce environment auth before proxying a port.
    if (metadata.port) portHttpServer.emit("connection", socket);
    else if (metadata.name) publicHttpServer.emit("connection", socket);
    else environmentHttpServer.emit("connection", socket);
  },
});
tunnel.on("connectionError", (error) => console.error(error));
tunnel.start();
// Obtain the main certificate after the tunnel is connected, so HTTP-01 can pass.
// On shutdown: tunnel.stop(); certificates.close();
```

The client emits `connected` (with the relay's `{ features, publicDomain? }`, also on `client.relayInfo` while connected), `disconnected`, and `connectionError`. `features` includes `"public-hosts"` when the relay routes names. It reconnects automatically with capped exponential backoff and jitter. `stop()` stops retries and closes streams. `getSecureContext` requests certificates on demand and keeps them renewed; forwarded port and public name hostnames are authorized with `allowLabel` before certificate issuance, so an unknown name never triggers ACME. Name hostnames are expected under `publicDomain` when the relay has one. The caller owns HTTP authentication and port proxying. Both main and port hosts support HTTP/1.1 WebSocket upgrades. ECH, HTTP/2, UDP, and arbitrary non-TLS TCP are outside this protocol.

## Wire protocol

`wss://<relay>/_hhh/tunnel` starts with text JSON: relay `{type:"challenge",nonce}`, environment `{type:"authenticate",slug,signature,maxStreams?,maxWindow?}`, relay `{type:"authenticated",maxStreams,maxWindow?,features,publicDomain?}`. The single-use nonce expires after ten seconds. The Ed25519 signature signs UTF-8 `hhh-relay/v1|<relayHost>|<slug>|<nonce>`; `relayHost` excludes the port. A new authenticated connection replaces the old one for that slug.

After authentication each binary WebSocket message is one frame: **u8 type, u32 big-endian stream ID, payload**. WebSocket fragmentation is handled at message boundaries. Frame size is bounded to 64 KiB. Only the relay opens streams, using monotonically increasing nonzero IDs.

| Type        | Value | Payload                                                                 |
| ----------- | ----- | ----------------------------------------------------------------------- |
| OPEN        | 1     | JSON `{label,kind:"tls"\|"http"\|"http-proxy",remoteAddr?,port?,name?}` |
| DATA        | 2     | Up to 16 KiB per sender chunk                                           |
| CLOSE       | 3     | byte `0`: half-close, byte `1`: reset both halves                       |
| WINDOW      | 4     | u32 big-endian bytes of new credit                                      |
| PING / PONG | 5 / 6 | Empty, stream ID 0                                                      |

Each direction starts with 256 KiB credit per stream. When both ends send `maxWindow`, a receiver may grant credit past that, up to the smaller of the two values, on streams where the window limits throughput; growth is capped at 16 MiB per tunnel at each end. Without the field both ends stay at 256 KiB, so old and new versions interoperate. A full reader stops returning credit; writers honor Node stream backpressure and WebSocket send completion. A stalled stream leaves other streams usable. PING/PONG detects dead tunnels. Streams have caps and idle timeouts; ClientHello parsing and authentication have separate size/deadline bounds.

On 443 the relay peeks and replays the full ClientHello, including fragmented TLS records. Its own SNI host serves sign-in and machines at `/` (also `/portal`), operator tools at `/portal/operator`, `/healthz`, `/_hhh/enroll`, `/_hhh/auth/config`, `/_hhh/auth/enroll`, `/_hhh/auth/register`, and `/_hhh/tunnel`. `<slug>.<relay>` and `<port>-<slug>.<relay>` go untouched to the owning environment, and with public hosts on, `<name>-<slug>` under the public domain (or the relay host without one). `port` and `name` restate the label; the receiver refuses a stream when they disagree. Unknown SNI closes the connection. Port 80 forwards only HTTP-01 GET paths to environments (including names under the public domain) and serves the relay's own challenges locally; other requests get a 308 HTTPS redirect.

## Verify

```sh
vp test run packages/relay-tunnel/src apps/relay/src
vp run --filter @t3tools/relay-tunnel typecheck
vp run --filter @t3tools/relay typecheck
vp lint packages/relay-tunnel apps/relay
```

Tests generate ephemeral self-signed certificates with `openssl`. The localhost integration test checks the environment certificate fingerprint, HTTP response, WebSocket upgrade, forwarded port, public names under a public domain, visitor caps, owner headroom, `block`, ACME routing, enrollment token reuse, tunnel replacement, and live revocation. TLS verification is relaxed only in that test. Account tests cover password linking, slug and key conflicts, hiding unconfigured endpoints, auth rate limits, signup, account removal, and migrating a pre-account state file.
