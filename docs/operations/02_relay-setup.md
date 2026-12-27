# Relay setup

**Only deploying apps?** Skip the relay. In **Settings → Deploy → Add → Your server**, paste the full link from `sudo -u p0server p0s connect`. Direct machine pairing also works without a relay.

## Quick start

Use a server with Docker Compose or a Proxmox VE host. Point your relay name and wildcard record (for example, `relay.yourdomain.com` and `*.relay.yourdomain.com`) at the public IP that serves HTTPS. If you already use **Nginx Proxy Manager**, keep ports 80 and 443 pointed at it.

Run this on the Docker server or as root on the Proxmox host.

```sh
curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install.sh | bash
```

- **Nginx Proxy Manager** — choose **2 (reverse-proxy)** on Docker or answer **yes** to the proxy prompt on Proxmox. [Set up one Proxy Host for both names](#sharing-an-ip-with-nginx-proxy-manager--npmplus). Use a proxy and relay you control. Both can read traffic in this mode.
- **Direct** — choose **1 (direct)** and forward TCP 80 and 443 to the relay. Disable DNS provider proxying. TLS terminates inside each environment.
- At the **admin** password prompt, press **Enter** to generate a password and save it in a password manager. You can also type and confirm a password of at least 12 characters. Skip the optional p0server panel URL unless you want all enrolled machines to see it. Never paste a p0server token here.

Docker installs in `~/p0code-relay`. Rerunning the installer preserves the Compose file and routing settings from `.env`. Proxmox creates an unprivileged Debian container on `vmbr0`. If using DHCP, reserve its IP on your router.

### Check the relay and link a machine

1. Open the **relay URL** (for example, `https://relay.yourdomain.com`) from another network. **Relay reachable** confirms the browser can reach the relay. Check the wildcard route separately with `doctor`.
2. If the installer already printed a setup link after its checks, use it. Otherwise run these commands on the Docker host.

   ```sh
   cd ~/p0code-relay
   docker compose exec relay p0relay doctor
   docker compose exec relay p0relay connect
   ```

   On Debian run `p0relay doctor` and `p0relay connect`. On Proxmox prefix each command with `pct exec ID --`, replacing ID with the container number. If multiple accounts exist, add `--user admin` to `connect` or choose another account.

3. On the machine running your agents, open **Settings → Sharing & access → Self-hosted relay**. Paste the complete setup link into **Relay URL or setup link**, confirm the displayed hostname and choose **Link relay**. The link is private, works once and expires after one hour. Create a fresh one per machine. You can still use the relay URL, username and password.
4. Wait for **Relay tunnel working**. Open the displayed **machine URL** from another network to verify its wildcard DNS and HTTPS route. Use **Create pairing link** to connect a phone or another computer. A setup link enrolls the machine at the relay. A pairing link grants access to that machine.

## Advanced setup

Run and operate the self-hosted relay ([`apps/relay`](../../apps/relay)) that makes environments
behind NAT reachable at public HTTPS origins. In end-to-end mode the relay routes raw TCP by TLS SNI. TLS for
`<slug>.<relay-host>` terminates inside the environment, so the relay never holds an environment
key. Confidentiality against a hostile relay without DNS control requires CAA account pinning.
A DNS operator can remove the pin and obtain another certificate (visible in Certificate
Transparency). Self-operation avoids a third party. Trust boundaries are in
[Self-hosted relay](../internals/06_relay.md).
There are no cloud accounts: local relay accounts (username and password) and enrollment tokens plus
the environment's own pairing and session auth are the only authority.

## DNS and ports

Point two DNS A records at the relay host or your reverse proxy:

- `relay.example.com`
- `*.relay.example.com`

For public tunnels on a separate domain (see [Public hosts](#public-hosts)), also point
`*.usercontent.example` at it.

For end-to-end TLS, forward TCP ports **80 and 443** directly or use TLS passthrough as described below.
Preserve the HTTP Host header and forward HTTP-01 requests without an HTTPS redirect.
The relay and each environment handle their own TLS.

## Docker hosts and reverse proxies

Use Linux containers on AMD64 or ARM64. The relay Compose file needs Docker Compose
2.23.1 or newer. On Linux and macOS use Bash. On Windows use WSL2 with Docker
Desktop integration or the PowerShell commands below. Keep the host awake.

Choose one routing method:

- **Direct on ports 80 and 443 (end-to-end TLS).** Choose mode `1` (`direct`) when ports 80 and 443 are dedicated to the relay.
- **Reverse proxy with TLS termination (recommended if you already run Nginx Proxy Manager / NPMplus, Caddy, or Traefik).**
  Choose mode `2` (`reverse-proxy`, or set `RELAY_BEHIND_PROXY=1`). Your existing reverse proxy stays on ports 80 and 443 and terminates TLS with a wildcard certificate for `RELAY_HOST` and `*.RELAY_HOST`, forwarding HTTP and WebSockets to the relay's HTTP port (default `8080`). No router port-forward changes and no extra HAProxy container are needed. Because your proxy terminates TLS, only use this mode with a reverse proxy and relay you operate yourself.
- **Existing TCP router with E2E TLS passthrough** (for example NPMplus/Nginx `stream` with `ssl_preread`, HAProxy, or Traefik TCP).
  Choose mode `3` (`passthrough`) for a TCP proxy running on the Docker host. Send the relay name and its subdomains to the relay's HTTP and TLS listeners (`127.0.0.1:18080` and `127.0.0.1:18443`). Preserve Host on HTTP without redirecting HTTP-01, and use SNI passthrough on TCP 443. Keep long-lived connections open. A proxy container on the same Docker network can use `relay:80` and `relay:443` instead.
- **Built-in HAProxy shared-IP router (advanced E2E).** Choose mode `4` (`shared-ip`) only if you must keep end-to-end TLS passthrough without configuring `stream`/`ssl_preread` in your existing HTTP proxy. Requires forwarding public 80/443 to the HAProxy edge instead of your existing proxy.

For PowerShell, start in an empty directory:

```powershell
$base = "https://raw.githubusercontent.com/p0code/p0code/main/docs/relay"
Invoke-WebRequest "$base/docker-compose.yaml" -OutFile docker-compose.yaml
Invoke-WebRequest "$base/.env.example" -OutFile .env
notepad .env
```

Set the actual relay hostname. For the included router, uncomment the shared
router settings in `.env`, including `COMPOSE_PROFILES=shared-ip`, the proxy address and relay binds. Both modes use the same file and commands.

```powershell
docker compose -p p0code-relay up -d
docker compose -p p0code-relay ps
docker compose -p p0code-relay exec relay p0relay user add admin
```

For an older installer-managed directory, back up the Compose files before
moving both old YAML files out of the directory. Download the single `docker-compose.yaml` above. Keep the existing project name, data volume and `.env`. For a shared router add `COMPOSE_PROFILES=shared-ip` to `.env`. Validate with `docker compose config --services` before starting. Expect `relay` and, for shared IP, `router`.
If `RELAY_VERSION=local`, add `RELAY_SOURCE_REF=main` or the original Git ref
before rebuilding. Test from outside the LAN after forwarding ports.

## Sharing an IP with Nginx Proxy Manager / NPMplus

### Option 1: Normal Proxy Host with TLS termination (recommended, no router changes)

1. Choose mode **2** in the Docker installer. For manual Compose installs set `RELAY_BEHIND_PROXY=1`, `RELAY_HTTP_BIND=8080` and `RELAY_TLS_BIND=127.0.0.1:0` in `.env`, then run `docker compose up -d`.
2. In Nginx Proxy Manager, request a certificate using a DNS challenge or import one covering **both** `relay.yourdomain.com` and `*.relay.yourdomain.com`. A wildcard alone does not cover the base name.
3. Create **one Proxy Host** with both names. Set **Scheme** to `http`, **Forward Hostname / IP** to the relay server’s private IP, and **Forward Port** to `8080` (or the port printed by the installer). In a proxy container, `localhost` points to the proxy itself. Enable **WebSockets Support**. In **SSL**, select the certificate and enable **Force SSL**.
4. [Check the relay and link a machine](#check-the-relay-and-link-a-machine). Expect `DNS, wildcard TLS, and reverse proxy routing look ready.` from `doctor`. A local health check alone only confirms the container is listening.

Restrict access to the relay HTTP port to your proxy. By default the relay sees the proxy address, so clients share its rate limit. For per-client limits, set `RELAY_TRUSTED_PROXIES` in `.env` to the proxy IP as seen by the relay and run `docker compose up -d`.

Because TLS terminates at your reverse proxy rather than inside each environment, environments linked to a behind-proxy relay do not request ACME certificates or show CAA pins. An environment originally linked for end-to-end TLS refuses behind-proxy streams until you explicitly link it again.

### Option 2: Keep E2E TLS passthrough inside NPMplus (`stream` + `ssl_preread`)

If you want TLS to keep terminating inside each environment **without** putting HAProxy in front of NPMplus or changing your router's port forwards, let NPMplus's own Nginx `stream` module split port 443 by SNI:

1. Run the relay in direct mode (no `shared-ip.yml`, listening on `80` and `443` on the relay host).
2. Move NPMplus's internal HTTPS listener off port 443 (e.g. `127.0.0.1:8443`) and add a `stream` block with `ssl_preread on` that maps `relay.yourdomain.tld` and `*.relay.yourdomain.tld` to `<relay-host-ip>:443` and `default` to `127.0.0.1:8443`.
3. On port 80, proxy `/.well-known/acme-challenge/` for `relay.yourdomain.tld` and `*.relay.yourdomain.tld` to `http://<relay-host-ip>:80` without Force SSL redirect.

### Option 3: HAProxy edge in front of Nginx Proxy Manager

**New Docker installation:** Enter the existing proxy host’s private IP or internal DNS name when prompted
or set `PROXY_IP` before running the installer. This assumes NPM listens on 80/443
and your router can remap incoming ports. Leave NPM and its certificates in place.
The installer adds HAProxy to the relay's Compose project. It reaches the relay over
Docker's internal network. The installer uses random loopback-only host ports for the relay so it can coexist with other containers.
Skip step 1 and the standalone Compose command in step 2. Run both curl tests before changing any forwarding.
If the installer times out while you test, the containers stay up. Rerun it after
forwarding is ready. Do not add an NPM Proxy Host or a redirect for the relay.

**Existing separate relay and NPM hosts:** Follow all four steps below.

Use [docker-compose.yaml](../relay/docker-compose.yaml) on a Docker host reachable by your
router. It puts HAProxy **before** Nginx Proxy Manager (NPM). Port 80 uses the
Host header, including certificate validation requests. Port 443 passes the
original TLS stream through based on the requested server name (SNI). Both
the relay hostname and its subdomains go to the relay. Other hostnames go to
NPM. If using a separate public domain, set RELAY_PUBLIC_DOMAIN for its wildcard
routes. Leave the existing NPM listeners in place.

The edge becomes a dependency for both services. Both backends see the
edge IP as the client. Review IP-based access controls, bans and rate limits
before switching. Do not allowlist the edge as a trusted end user. NPM needs a separate
public IP or transparent routing to retain source addresses. The relay can take them from
the edge; see [Keep client addresses](#keep-client-addresses).

1. Download the Compose file to an empty directory. Set the actual LAN addresses
   in a file named `.env`. Never use the public hostname as a backend or point
   the proxy back at these new listeners. Use spare ports if 8080 or 8443 is busy.

   ```dotenv
   RELAY_HOST=relay.yourdomain.tld
   RELAY_IP=192.168.1.21
   PROXY_IP=192.168.1.22
   EDGE_HTTP_PORT=8080
   EDGE_TLS_PORT=8443
   ```

2. Run `docker compose up -d router`. Test from the LAN before
   changing forwarding. Substitute your own names and the edge host IP.
   The first command should return a relay 404 for the nonexistent token,
   without an HTTPS redirect. The second should load an existing site with
   its normal certificate.

   ```sh
   curl -i --connect-to relay.yourdomain.tld:80:192.168.1.23:8080 http://relay.yourdomain.tld/.well-known/acme-challenge/check
   curl -I --connect-to www.yourdomain.tld:443:192.168.1.23:8443 https://www.yourdomain.tld/
   ```

3. Save your current NAT configuration. Forward public TCP 80 to the edge's
   8080 and public TCP 443 to its 8443. Keep DNS for the relay and wildcard
   pointed at the shared public IP. Route IPv6 through the same edge if you
   publish AAAA records. No relay Proxy Host or certificate is needed in NPM.
4. Allow the relay to retry certificate issuance. Check an existing site and
   `https://relay.yourdomain.tld/healthz` from outside the LAN. Expect `ok`.
   Verify a paired environment on its own subdomain. If existing sites break,
   restore the previous NAT rules **before** stopping the edge.

**Single public IP on a VPS without port remapping:** Keep the NPM admin port unchanged. Back up its Compose file and check that you can still reach the VPS independently. Use a maintenance window. Move NPM’s published HTTP and HTTPS ports to 9080 and 9443 (container ports remain 80 and 443). Restrict those backend ports to the router. Use the private host address reachable by the router container. Set `PROXY_HTTP_PORT=9080` and `PROXY_TLS_PORT=9443` in the relay’s `.env`. Test the edge on 8080 and 8443 as in step 2. Then set `EDGE_HTTP_PORT=80` and `EDGE_TLS_PORT=443` and run `docker compose up -d` in the relay directory. Check an existing HTTPS site immediately. To roll back, stop the router with `docker compose stop router`, restore NPM’s original ports and recreate NPM from its saved Compose configuration.

**After cutover:** If the first certificate request ran before forwarding was ready, trigger an immediate certificate retry with `docker compose kill -s HUP relay` (without dropping tunnels) and run `docker compose exec relay p0relay doctor` to verify wildcard DNS, HTTP routing, and HTTPS. Test a paired environment from mobile data even if all checks pass.

The router works with an existing relay installation. Updated relays add an
HTTP-01 response marker for `hhh-relay doctor`. Older versions can appear as
another service to a newer doctor. A host without NAT loopback may also fail
the local check. Test from outside the LAN to confirm.

### Keep client addresses

Behind the edge every client has the same address, so they share one rate limit: a stranger's
failed sign-ins can block everyone's. Set `RELAY_PROXY_PROTOCOL_FROM` to the address or CIDR
range the edge connects from. The edge then sends the PROXY protocol v2 header and the relay
uses the address in it. It is off by default.

- **Relay and router in one Compose project.** Add the project network to `.env`, then run
  `docker compose up -d` so both restart together.

  ```sh
  echo "RELAY_PROXY_PROTOCOL_FROM=$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' p0code-relay_default)" >>.env
  ```

- **Separate hosts.** Set the edge host's address on both sides: in the `.env` beside
  `docker-compose.yaml`, and in the relay's settings.

The relay refuses a connection from a listed address without the header, and ignores headers from
any other address. List only the edge: anything listed can claim to be any client. Update the relay
before setting this. An older relay does not understand the header and refuses every connection.

## Docker (GHCR)

The relay image is published to `ghcr.io/p0code/p0code-relay` for `linux/amd64` and
`linux/arm64`. Installing needs no checkout: two files, one command.

```sh
mkdir relay && cd relay
curl -fsSLO https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/docker-compose.yaml
curl -fsSLO https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/.env.example
mv .env.example .env   # set RELAY_HOST (required) and RELAY_ACME_EMAIL
docker compose up -d
docker compose ps
docker compose exec relay p0relay user add alice
```

The admin commands work the same in the container — `enroll`, `ls`, `revoke`, `block`, `doctor`:

```sh
docker compose exec relay p0relay enroll
docker compose exec relay p0relay ls
docker compose exec relay p0relay revoke abcdef
docker compose exec relay p0relay block docs-abcdef
docker compose exec relay p0relay doctor
```

If you would rather not use compose, the same image with `docker run`:

```sh
docker run -d --name relay --restart unless-stopped \
  -p 80:80 -p 443:443 -v relay-data:/data \
  -e RELAY_HOST="${RELAY_HOST:?Set RELAY_HOST to your real DNS name first}" \
  ghcr.io/p0code/p0code-relay:latest
docker exec -it relay p0relay user add alice
```

What to know about this install:

- **State.** The `relay-data` volume holds the SQLite state and the ACME certificates
  (`RELAY_STATE=/data/state.sqlite`, `RELAY_CERT_DIR=/data/certs`). Back it up before upgrades;
  it is the only copy of the accounts, enrollments and issued certificates. The standalone compose
  file names the project, so the volume is `p0code-relay_relay-data` wherever you run it.
- **One `serve` per state file.** A second server on the same volume fails; do not run two
  replicas against it. Admin commands may run alongside the server.
- **Tags.** `latest` moves with every push to `main`; releases add `vX.Y.Z` and every build adds
  `sha-<short>`. Set `RELAY_VERSION=vX.Y.Z` in `.env` for a reproducible install.
- **Registry access.** If the image is missing and GHCR denies the pull, Compose builds
  from GitHub. Allow a few minutes on the first run. Leave RELAY_VERSION unset for main,
  or use a release tag. For other image tags, set RELAY_SOURCE_REF to the matching full
  Git commit. To refresh a local build, run `docker compose up -d --build`.
- **Readiness.** `docker compose ps` shows healthy once the relay answers `p0relay healthcheck` inside the container (HTTPS in E2E mode, HTTP in behind-proxy mode).
  Check `https://<relay-host>/healthz` from outside your network too. Expect `ok`.
  For DNS, forwarding or certificate problems, run
  `docker compose exec relay p0relay doctor`.

To run from a checkout and build the image yourself, use the contributor overlay:

```sh
cd apps/relay
RELAY_HOST=relay.example.com RELAY_ACME_EMAIL=you@example.com \
  docker compose -f docker-compose.yml -f compose.build.yml up -d --build
```

Compose reads its variables at `docker compose up` and again at each `docker compose exec`, so keep
the `.env` (or exports) around.

## Proxmox or Debian (no Docker)

On a Proxmox VE host, one command creates an unprivileged Debian container and installs the relay
in it as a systemd service. It asks for the relay hostname, an optional ACME email, an optional
first relay account, and the container's IP (DHCP by default):

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/proxmox.sh)"
```

For a Debian VM or server, run the installer it uses directly, as root:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install-debian.sh)"
```

**Recover an interrupted Proxmox installation.** If the container exists and setup stopped after writing its settings, run `pct list` on the host. Find `p0code-relay` and enter it with `pct enter ID`, replacing ID with its number. Inside that container, run the Debian command above with `RELAY_ADMIN_USER=admin` before `bash`. This installs missing packages such as `libatomic1`, reuses the saved hostname, and prompts for the password if admin was never created.

Both take their answers from the environment too (`RELAY_HOST`, `RELAY_ACME_EMAIL`,
`RELAY_ADMIN_USER`, and on Proxmox `CTID`, `STORAGE`, `BRIDGE`, `IP`, `GATEWAY`, `CORES`, `MEMORY`,
`DISK`); the comments at the top of each script list them. What the install leaves behind:

- Node from nodejs.org (checksum-verified) in `/opt/node`, and only `apps/relay` and
  `packages/relay-tunnel` from the repository in `/opt/p0code-relay`, built like the Docker image.
- Settings in `/etc/p0code-relay.env`; state and certificates in `/var/lib/p0code-relay`, owned by
  the `p0relay` user. Back that directory up before upgrades.
- The `p0code-relay` service, which binds 80 and 443 with only `CAP_NET_BIND_SERVICE` (or plain HTTP in behind-proxy mode). Missing DNS is re-checked every 10–60 seconds; failed ACME orders back off exponentially (5 minutes, doubling, at most hourly) to respect Let's Encrypt rate limits. Run `systemctl reload p0code-relay` (sends `SIGHUP`) after fixing DNS or port forwarding to retry certificate issuance immediately without dropping tunnels.
- `p0relay` (and its legacy alias `hhh-relay`) wraps admin commands against the service's state (`p0relay user add alice`, `p0relay enroll`, `p0relay doctor`), and `p0code-relay-update` reinstalls the latest relay atomically, keeping settings and accounts. On Proxmox: `pct exec <ctid> -- p0code-relay-update`.

If the new relay does not start listening, the installer puts the previous one back. That restores
the program only: the state database and Node in `/opt/node` stay as the new version left them.

**Updates from p0code.** Install a release tag with `RELAY_APP_UPDATES=1` to let an operator update
the relay from [Review updates](../user/updating.md#update-your-relay):

```sh
RELAY_APP_UPDATES=1 P0CODE_REF=v1.2.3 bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install-debian.sh)"
```

- This adds the root-owned `p0code-relay-update.path` and `p0code-relay-update.service` units. The
  relay itself stays unprivileged and can only name a newer official release.
- Follow an update with `journalctl -u p0code-relay-update`. Its last result is in
  `/var/lib/p0code-relay-updater/status.json`.
- Installing a branch such as `main` later pauses this until a release tag is installed again.
- `p0code-relay-update` reinstalls the release that is already there. To choose another by hand, run
  `P0CODE_REF=v1.2.4 p0code-relay-update`.
- `RELAY_APP_UPDATES=0` removes the units. Leaving it unset keeps the current choice.

## Run with Node

From the repository root (Node 26 and Vite+ installed):

```sh
vp install
RELAY_HOST=relay.example.com RELAY_ACME_EMAIL=you@example.com \
  node apps/relay/src/cli.ts serve
```

## Admin commands

`p0relay [serve|healthcheck|doctor|connect|enroll|ls|revoke|release|block|unblock|blocked|user] [options]` (legacy alias: `hhh-relay`) is installed in both the Docker image (`docker compose exec relay p0relay <command>`) and Debian/Proxmox installs (`p0relay <command>`). From a checkout, run `node apps/relay/src/cli.ts <command>`. Commands that read or write state open the SQLite file at `--state` / `RELAY_STATE` (default `./relay-data/state.sqlite`); `doctor`, `healthcheck`, and `--help` never create or modify state. Run only one `serve` per state file. A running server observes revocations from another process within about one second and closes the live tunnel; a newer authenticated tunnel for a slug replaces the old one.

- `serve` — run the relay. Requires `--host` / `RELAY_HOST`. It refuses the documentation
  placeholder `relay.example.com`, checks that the host resolves before ordering a certificate, and
  keeps retrying a failed order with backoff instead of exiting.
- `doctor` — check DNS, ports 80/443 and the stored certificate, and print what to fix. It never
  changes state.
- `connect [--user <name>]` — print a private setup link for one machine. Requires `RELAY_HOST` or `--host`. With one active account the link belongs to it. With several, specify the owner. With none, the machine links without account discovery. The fragment contains a random single-use token, hashed at rest and valid for one hour. Keep the output out of logs.
- `user add <username>` — create an account. Press Enter to generate a password, or type and confirm at least 12 characters.
- `user passwd <username>` — change the account's password. `user list` lists accounts as JSON;
  `user rm <username>` deletes the account, invalidates unused setup links and revokes its environments.
- `enroll` — print a one-time enrollment token valid for one hour. Pass it privately to the
  environment owner, who links with
  `p0 relay link https://relay.example.com --token-stdin` and pipes the token in. Tokens are SHA-256
  hashed at rest.
- `ls` — list enrolled environments (slug, public key, creation time) as JSON.
- `revoke <slug>` — remove an environment: its live tunnel closes and it can no longer
  authenticate.
  Its slug stays reserved for the same environment key, because saved clients still trust that
  hostname. `user rm` reserves slugs the same way.
- `release <slug>` — give up that reservation, so any environment can enroll the slug.
- `block <name-label>` — refuse one public tunnel name label, such as an abusive public tunnel
  `docs-abcdef`, without unlinking its environment. Live connections to it close within about a
  second. `unblock <name-label>` lifts it; `blocked` lists blocked labels as JSON. Bare `<slug>` and
  `<port>-<slug>` labels are refused here: use `revoke <slug>` to cut an environment's own host.

Slugs are 6–32 lowercase letters/digits starting with a letter. The database stores public keys
only, never environment private keys, and an enrollment cannot overwrite an enrolled slug.
Passwords are salted scrypt hashes (`N=2^15, r=8, p=1`); plaintext passwords and hashes are never
logged.

## Accounts

Account-owned setup links and password sign-in both let machines on the same account discover each other. Pairing is still required to access another machine.

1. Run `p0relay user add alice` on the relay. Press Enter to generate a password or type and confirm your own. For scripts, set `P0_RELAY_USER_PASSWORD`.
2. In the app's relay settings, choose account sign-in, enter the relay URL, username and password.
   The app sends the password once to `POST /_hhh/auth/enroll` and stores only the returned slug; the
   password is never stored client-side.
3. Re-linking the same environment key with the same account returns the same slug. An environment
   key owned by another account, or a slug that is already taken, is refused with `409`.

`GET /_hhh/auth/config` returns `{ "signup": false, "password": true }` so the app can offer account
login. Until at least one account exists, the auth endpoints answer `404`, like an unconfigured
relay.

**Signup** is off by default. Start with `--allow-signup` (or `RELAY_ALLOW_SIGNUP=1`) to enable
`POST /_hhh/auth/register`; passwords still need 12+ characters. Registering a name that already
exists answers like a new signup and leaves the account unchanged, so signup cannot be used to list
accounts. Both signup and login are limited to 5 attempts per minute per source IP (IPv6 clients
share a /64) and bodies are capped at 8 KiB.

**Removing an account** with `user rm` deletes the account and revokes every environment it owns:
their live tunnels close within about a second and they can no longer authenticate. Environments
enrolled with `p0relay enroll` or an accountless link are untouched. Use `revoke <slug>` to remove one
environment without touching the account.

The token path is unchanged: `enroll` plus `POST /_hhh/enroll` remains the advanced/automation
route for agents and CI.

## Flags

| Flag                    | Environment variable        | Default                                                   |
| ----------------------- | --------------------------- | --------------------------------------------------------- |
| `--host`                | `RELAY_HOST`                | required for serve                                        |
| `--state`               | `RELAY_STATE`               | `./relay-data/state.sqlite`                               |
| `--bind-host`           | `RELAY_BIND_HOST`           | `0.0.0.0`                                                 |
| `--tls-port`            | `RELAY_TLS_PORT`            | `443`                                                     |
| `--http-port`           | `RELAY_HTTP_PORT`           | `80`                                                      |
| `--cert-dir`            | `RELAY_CERT_DIR`            | `./relay-data/certs`                                      |
| `--cert`, `--key`       | `RELAY_CERT`, `RELAY_KEY`   | ACME when omitted                                         |
| `--email`               | `RELAY_ACME_EMAIL`          | optional ACME contact                                     |
| `--directory-url`       | `RELAY_ACME_DIRECTORY_URL`  | Let's Encrypt production                                  |
| `--max-streams`         | `RELAY_MAX_STREAMS`         | `128` per tunnel                                          |
| `--idle-timeout-ms`     | `RELAY_IDLE_TIMEOUT_MS`     | `120000` per stream                                       |
| `--public-hosts`        | `RELAY_PUBLIC_HOSTS=1`      | off                                                       |
| `--public-domain`       | `RELAY_PUBLIC_DOMAIN`       | none (names use `--host`)                                 |
| `--allow-signup`        | `RELAY_ALLOW_SIGNUP=1`      | off                                                       |
| `--proxy-protocol-from` | `RELAY_PROXY_PROTOCOL_FROM` | none; comma-separated addresses or CIDR ranges            |
| `--behind-proxy`        | `RELAY_BEHIND_PROXY=1`      | off; accept HTTP/WS behind a TLS-terminating proxy        |
| `--trusted-proxies`     | `RELAY_TRUSTED_PROXIES`     | none; comma-separated proxy IPs/CIDRs for X-Forwarded-For |

## Public hosts

Environments can publish a dev server, a file or a static folder as a public tunnel at
`<name>-<slug>.<domain>`. The relay routes those hostnames by SNI like every other environment
host: TLS still terminates on the environment, so the relay sees the hostname, the visitor's IP
and byte counts, never paths, headers or bodies. Names are owned by the environment and namespaced
by its slug; the relay keeps no registry.

- **Off by default.** Start with `--public-hosts` (or `RELAY_PUBLIC_HOSTS` set to `1`, `true`, `yes`
  or `on`, case-insensitive). Off, name hostnames
  are refused at SNI, and environments are told so when they connect. Hosting public content on
  your domain is an abuse and phishing liability, so think before enabling it on a shared relay.
- **Separate domain (recommended).** `--public-domain usercontent.example` puts names under that
  domain and nowhere else; `<slug>` and `<port>-<slug>` stay under `--host`. Tunnel pages run
  arbitrary JavaScript, and under `--host` they are same-site with the environment's own origin.
  The domain needs wildcard DNS to the relay and must not overlap `--host`. Without it, names live
  under `--host`.
- **Visitor limits.** Every label except an environment's own `<slug>` is a visitor: each source IP
  (IPv6 clients share a /64) gets a burst of 100 new connections, refilled at 20 a second, with at
  most 64 open. A visitor stream the environment has not answered closes after 15s; an answered one
  gets `--idle-timeout-ms`. Visitors are refused once a tunnel has `min(16, floor(maxStreams/2))`
  streams left. Only the environment's own `<slug>` uses those, and one source IP cannot open more
  than the visitors' share there, so the owner still connects when a tunnel is busy.
- **Changing the domain.** Each environment keeps the domain it first saw. After you add, change or
  remove `--public-domain`, its public tunnels stay off and its relay status asks the owner to link
  again. Its own host and ports keep working.
- **Takedown.** `block <name-label>` kills one public tunnel name; `revoke <slug>` kills the whole
  environment.

Public tunnel certificates are issued by the environment over HTTP-01 through port 80, the same way
as port hosts. Each name hostname appears in Certificate Transparency logs once its certificate is
issued.

## Certificates

The relay holds a certificate for its own control hostname only (its `/_hhh/*` endpoints).
Environments terminate TLS for `<slug>.<relay-host>` and `<port>-<slug>.<relay-host>` themselves
with certificates they own.

- **ACME (default).** HTTP-01 through the relay's own port 80. Certificates and private keys are
  saved atomically under `--cert-dir` and renewed at two thirds of their lifetime. Set `--email` /
  `RELAY_ACME_EMAIL` as the ACME contact.
- **Let's Encrypt staging.** Pass
  `--directory-url https://acme-staging-v02.api.letsencrypt.org/directory` for testing.
- **Bring your own.** `--cert` and `--key` (or `RELAY_CERT` / `RELAY_KEY`) name PEM files covering
  the relay's own hostname, for example from a private CA. Both are required together.

On the environment, `T3CODE_RELAY_CERT` / `T3CODE_RELAY_KEY` supply an environment-owned
certificate instead of ACME, and `T3CODE_RELAY_CA_CERT` names an extra CA the environment adds to
its system trust store to verify the relay's control-channel certificate. It does not replace the
public roots.

## Environment side

Link an environment with
`p0 relay link https://relay.example.com --token-stdin` and pipe the token in (the relay subcommand
accepts `--base-dir` / `--dev-url`). `p0 relay status` shows the link, public origin, certificate
state, any current problem, and exposed ports as JSON; `p0 relay unlink` disconnects. A running
server applies the change immediately; a stopped server keeps the link in its state and serves the
relay on next start.

Link errors name the cause: an unreachable host, a TLS failure (set `T3CODE_RELAY_CA_CERT` for a
private CA), an expired token, a URL that points somewhere else, an outdated relay, or a rate
limit.

The public origin `https://<slug>.<relay-host>` mints everything clients use: pairing URLs
(`<public origin>/pair#token=…`), guest links (`<public origin>/guest#…`), webhooks
(`<public origin>/api/hooks/<hookId>/<token>`), and forwarded ports
(`https://<port>-<slug>.<relay-host>`). The stock mobile app and any browser pair and connect
through it without special configuration. See [Remote access](../user/remote-access.md) for the
user flow.

Environment variables on the environment side:

| Variable                                 | Meaning                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| `T3CODE_PUBLIC_ORIGIN`                   | Manual public origin when your own reverse proxy serves the environment instead of the relay |
| `T3CODE_ACME_EMAIL`                      | ACME contact for the environment's own certificates                                          |
| `T3CODE_ACME_DIRECTORY`                  | ACME directory URL override, e.g. Let's Encrypt staging                                      |
| `T3CODE_RELAY_CERT` / `T3CODE_RELAY_KEY` | Environment-owned certificate and key instead of ACME                                        |
| `T3CODE_RELAY_CA_CERT`                   | Extra CA added to the system roots for the relay's control-channel certificate               |

`T3CODE_PASSKEY_RP_DOMAINS` is build-only; see [Desktop passkeys](#desktop-passkeys).

## Troubleshooting

- **Relay reachable but machine URL fails** — check that the Proxy Host and certificate each include both names, and that WebSockets Support is on. Run `p0relay doctor`. If your router lacks NAT loopback, verify both URLs from mobile data.
- **Unknown command: connect** — update the relay image with `docker compose pull relay && docker compose up -d` in the install directory, or run `p0code-relay-update` on Debian. Password sign-in still works with older releases.
- **Setup link expired or already used** — run `p0relay connect` again. Paste the entire link, including the fragment, directly into settings.
- **`RELAY_HOST or --host is required`** — `serve` needs the relay's own hostname.
- **`RELAY_HOST is still the documentation placeholder`** — set your real hostname instead of
  `relay.example.com`; the relay refuses to order a certificate for a domain it cannot own.
- **`Both cert and key are required`** — `--cert` and `--key` must be passed together.
- **The relay kept running but has no certificate yet** — run the doctor
  (`hhh-relay doctor`, or `docker compose exec relay node apps/relay/src/cli.ts doctor`) and read
  the logged reason. The relay checks DNS before ordering and backs off after a failed order, so it
  stays up instead of crash-looping into a Let's Encrypt rate limit. The app's relay status shows
  the same reason once the environment is linked.
- **A `*.relay` hostname refuses connections or shows a wrong certificate** — check the DNS
  records, the enrollment (`hhh-relay ls`), and that the environment tunnel is up
  (`p0 relay status` on the environment). Unknown SNI closes the connection.
- **Environment certificates fail / HTTP-01 is not answered** — port 80 must be open to the relay
  and the environment's tunnel must be connected, because the challenge is forwarded through it.
  For a first try, point both sides at the Let's Encrypt staging directory and enroll a test
  environment.
- **Sign in says the relay has no account yet** — create the first account on the relay
  (`hhh-relay user add alice`, or the Docker CLI form above). Until one exists, the account
  endpoint answers `404`, and the app reports it as an unconfigured relay rather than an old one.
- **Environment cannot link** — the enrollment token expires after one hour; mint a fresh one, or
  create an account with `hhh-relay user add` and sign in with its password. Account and signup
  attempts are limited to 5 per minute per IP, so a locked-out burst waits a few seconds. The
  environment can add the relay's private CA to its system roots with `T3CODE_RELAY_CA_CERT`; public
  roots remain trusted.
- **Tunnel keeps dropping** — check `--max-streams`, `--idle-timeout-ms`, and the environment's
  log. A relay behind a NAT that lacks 80/443 passthrough, or in front of a TLS-terminating proxy,
  shows up here.
- **A public tunnel hostname refuses connections** — the relay needs `--public-hosts`; with
  `--public-domain`, the name lives only under that domain (check its wildcard DNS). Check
  `hhh-relay blocked`. Busy tunnels refuse new visitor connections before the owner's.
- **`A public domain needs public hosts enabled`** — pass `--public-hosts` with `--public-domain`.
- **SQLite busy or a second `serve` fails** — run only one `serve` per state file.
- **Docker** — compose reads its variables at `docker compose up` and again at each
  `docker compose exec`; keep the `relay-data` volume. `docker compose pull` answering denied or
  unauthorized can be handled by running `docker compose up -d --build` with the current Compose file.

## Desktop passkeys

Passkeys in a signed macOS build need an explicit App ID with **Associated Domains** and a
matching distribution provisioning profile. Signed builds—including local signed builds—set
`T3CODE_APPLE_TEAM_ID`, `T3CODE_MACOS_PROVISIONING_PROFILE`, and `T3CODE_PASSKEY_RP_DOMAINS`
(comma-separated); each RP domain must serve Apple's
`/.well-known/apple-app-site-association`. Bump the build version after changing Associated
Domains so macOS refreshes cached Shared Web Credentials. Unsigned `dev:desktop` cannot exercise
passkeys.

### Pin certificate issuance

With end-to-end TLS, relay status and the web, desktop, and mobile relay settings show the environment's
ACME account URI and the exact DNS CAA records. Publish every record before relying on relay
confidentiality, including a record for each exposed port host. Port hosts are siblings of the
environment host, so CAA on the slug alone does not cover them. The record format is:

```text
<host> CAA 0 issue "letsencrypt.org; accounturi=<account URI>; validationmethods=http-01"
```

Keep the account key and URI together when restoring state. This pin prevents a relay without DNS
control from obtaining another trusted certificate through HTTP-01. A DNS operator can remove the
pin and mis-issue; monitor Certificate Transparency for unexpected issuance. Running your own relay
avoids a third party. Without the pin, a hostile relay can impersonate your environment.

For CLI enrollment, pipe the token to `p0 relay link https://relay.example.com --token-stdin`, set
`T3CODE_RELAY_ENROLLMENT_TOKEN`, or omit both in a terminal for a masked prompt. Avoid `--token`,
which exposes the credential in shell history and process arguments.
