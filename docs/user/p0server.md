# Deploy Docker images with p0server

p0server is a standalone deployment service for a Linux VPS. It runs prebuilt Docker images and uses your existing Caddy instance to give each app its own address. The executable is called `p0s`.

## Install

Use a fresh Ubuntu 24.04 VPS with systemd, an amd64 or arm64 CPU, and enough memory and disk for your app’s Docker builds. Point a wildcard DNS record such as `*.apps.example.com` at its public IP. Remove stale AAAA records if the VPS has no working IPv6. Allow inbound TCP 80 and 443 in both the host firewall and your cloud provider's firewall; keep port 3780 private.

Install curl and CA certificates if your image does not include them:

```sh
sudo apt-get update && sudo apt-get install -y curl ca-certificates
```

The one-line installer selects your CPU architecture and verifies the release archive's SHA-256 before installing it:

```sh
curl -fsSL https://github.com/p0code/p0code/releases/latest/download/p0s-install.sh | sudo sh
```

The installer installs Docker, its buildx plugin and Caddy from Ubuntu's packages if missing, creates the service user and private state directory, adds the Caddy snippet import, and starts p0server at boot. On a box with an existing Caddyfile, it preserves your sites. Caddy's local admin endpoint must be enabled. The service user needs read access to the main Caddyfile and its imports.

Release assets are named `p0s-linux-amd64.tar.gz` and `p0s-linux-arm64.tar.gz`, each with a `.sha256` file. Older p0code releases do not include p0server. If the latest stable release has no installer yet, download `p0s-install.sh` from a [release containing p0server assets](https://github.com/p0code/p0code/releases), then run `sudo sh p0s-install.sh --version TAG` with that release's full tag, including any nightly suffix. No Go, Node or repo checkout is needed on the VPS.

Configure your domain, substituting your own for `apps.example.com`:

```sh
sudo -u p0server p0s config set base-domain apps.example.com
sudo -u p0server p0s config set tls on
sudo -u p0server p0s config set admin-subdomain deploy
sudo -u p0server p0s pair
```

Open the printed `https://deploy.apps.example.com/login` URL and enter the code. Keep the code private: it grants full administrator access, expires after ten minutes, and works once. The browser session lasts 24 hours. If DNS or HTTPS is not ready, fix it and run `p0s pair` again for a fresh code. If OAuth sign-in fails later, a new pairing code still lets the server owner in.

After signing in, run `sudo -u p0server p0s connect` to link p0code. Its secret line belongs in **Settings → Deploy → Add → Your server (p0server)**. Anyone holding it can control Docker on this VPS; save it only in trusted clients. Revoke a lost line with `p0s token list` and `p0s token revoke ID`, running both as the service user.

The service listens on `127.0.0.1:3780`. It owns `/etc/caddy/conf.d/p0server.caddy` and validates and reloads the main Caddyfile when routes change. Changing the base domain, TLS or admin subdomain ends browser sessions, and changing the base domain also updates every app address. Deploy and MCP tokens keep working. To disable TLS, first clear the admin subdomain with `sudo -u p0server p0s config set admin-subdomain ''`.

### Build from source

On your build machine, install the repo's Vite+ setup and Go 1.27.1, then run from the repo root:

```sh
. ~/.config/vite-plus/env
vp install
apps/p0server/scripts/build.sh arm64 /tmp/p0s-linux-arm64
# Or: apps/p0server/scripts/build.sh amd64 /tmp/p0s-linux-amd64
```

Copy the matching binary plus `scripts/install.sh`, `scripts/p0server.service`, `scripts/p0server-update.path` and `scripts/p0server-update.service` to the VPS, keeping the installer and units in the same directory. Run `sudo sh install.sh /path/to/p0s-linux-arm64` there. Local binary installs trust the binary you supply; release installs verify the archive checksum.

## Upgrade and recover

Rerun the one-line installer to upgrade to the latest stable release, or use `sudo sh p0s-install.sh --version TAG` to select a particular release. Reinstalling keeps your configuration, credentials, and apps. An automatic install refuses to downgrade a newer release; switching to an older version requires an explicit `--version TAG`. It briefly stops a running panel, copies existing state, binary, unit, and Caddy files into a private directory under `/var/backups/p0server`, and replaces the binary. Running or failed services restart and must become ready within 90 seconds, including deployment recovery. App containers keep running during the panel restart. Only a cleanly inactive service stays stopped, and its boot setting is preserved. If startup fails, the installer restores the old binary and unit when available, restores any Caddy import it changed, and restarts a previously running or failed service. It keeps the backup and reports where to find the logs. Selecting a release from before remote updates were supported disables the updater; rerun an installer from a newer release to enable it again. A failed first install has no backup to restore: it stops and disables p0server, removes the new binary/unit and any snippet it created, and restores the Caddy import it changed. Fix the reported issue and rerun the installer.

Backups contain OAuth secrets and app environment values. Copy them off the VPS securely and remove older ones when you no longer need them. They do **not** include Docker images, volumes, container files, or Caddy certificates. [Back up app storage](#keep-app-files) separately. Avoid changing configuration or deploying while an upgrade is running.

For a manual rollback, stop p0server, restore `p0s` and `p0server.service` from the printed backup directory to `/usr/local/bin/p0s` and `/etc/systemd/system/p0server.service`, then run `sudo systemctl daemon-reload` and `sudo systemctl start p0server`. If you also need to restore state, copy `state.json` to `/var/lib/p0server/state.json` while the service is stopped, with owner `p0server:p0server` and mode `0600`. Review the saved Caddy files before restoring them and reload Caddy afterward. Restoring state does not roll back changes to Docker containers.

### Updating from p0code

In the p0server panel, open **Settings → Server updates → Check for updates**. Stable installs check the latest stable release. Nightly installs check the 20 most recent published releases for a newer nightly. Only releases with a Linux archive and checksum for your CPU are offered. The check contacts GitHub when you click it and never installs automatically.

Review the version, click **Install**, and confirm. An active upload or queued or running build blocks the update. Avoid starting new deployments until the panel reconnects. Running apps stay online. After the restart, check the running version and click **Reload panel** for the new interface. If installation fails, Settings shows the last error and available installer output.

Linked **Your server (p0server)** targets appear in p0code's **Update N machines** dialog. Select a server to install the same release as p0code. The panel briefly disconnects while it restarts; app containers keep running. p0code waits for it to come back and reports the result. Updates from this dialog refuse downgrades.

Older boxes need one manual installer run to enable this feature. Download `p0s-install.sh` from a [release containing the updater](https://github.com/p0code/p0code/releases), then run `sudo sh p0s-install.sh --version TAG`, replacing `TAG` with that release's full tag. This preserves existing configuration, tokens and apps. Afterward updates can start from p0code.

Remote updates require the installed systemd service and its default state directory; foreground servers and disabled update watchers do not offer this feature. The installer enables `p0server-update.path`, which hands release requests to a root systemd service. The panel itself stays unprivileged. The updater only installs official p0code releases with verified checksums. Its last result and the end of its log survive panel restarts. If installation fails, the installer restores the previous binary when available and p0code shows the failure. For details, run `sudo journalctl -u p0server-update -n 80 --no-pager`; the last result is also in `/var/lib/p0server-updater/status.json`. To disable remote updates, run `sudo systemctl disable --now p0server-update.path` and remove `/etc/systemd/system/p0server-update.path` and `/etc/systemd/system/p0server-update.service`, then `sudo systemctl daemon-reload`. Rerunning the installer enables updates again.

Downloads have time limits, and an interrupted updater records failure and clears its request through a systemd cleanup step. If the machine loses power during installation or the panel does not recover, check `sudo systemctl status p0server p0server-update.path --no-pager` and the updater journal, then rerun the installer from a working release. If a storage fault prevents the updater from saving its result, repair the storage first and rerun the installer. A corrupt or interrupted last result can be retried from p0code once the service is healthy.

### After updating from an older release

Routes and the systemd unit are corrected when the new release starts. Two things need you:

- **Redeploy each app once.** Older releases let Docker pick a new local port for an app every time Docker started, so after a reboot an app's address could briefly reach a different app, even one that requires sign-in. Apps deployed from this release on keep their port. To find apps that still need it, run `sudo docker ps -a --filter label=dev.p0code.deploy.app --format '{{.Names}} {{.Ports}}'` and look for ports of 32768 or above. Redeploy stopped apps too, and open an app's page and choose **Redeploy** rather than **Restart**.
- **Install buildx if builds report that it is missing.** The first update started from p0code still runs the previous installer, which does not add it. Run `sudo apt-get install docker-buildx`, or `docker-buildx-plugin` if Docker came from Docker's own repository. Rerunning the installer also adds it.

## Check the service

Over SSH, run `sudo -u p0server p0s apps` to see each app's address, deployment time, current image and previous image. This reads the last saved deployments even if the panel or Docker is down. It does not check which containers are running.

Use `sudo -u p0server p0s apps --json` to compare servers in a script. The JSON array includes `imageId` and, when available, `previousImageId` so you can distinguish two versions with the same tag.

```sh
sudo systemctl status p0server --no-pager
sudo journalctl -u p0server -n 80 --no-pager
sudo -u p0server p0s config get
sudo -u p0server docker info
sudo -u p0server caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
curl -fsS http://127.0.0.1:3780/login >/dev/null
```

p0server keeps running while Docker or Caddy is stopped and picks up again when they return. If the panel is unreachable, check that `deploy.apps.example.com` resolves to this VPS, TCP 80/443 reach Caddy, and `systemctl status docker caddy` reports both running. Certificate issuance needs public DNS and access from the certificate authority. The CLI refuses to change state owned by another user, including when run as root. Run it as `sudo -u p0server p0s …`. The exception is `sudo p0s connect`: on an installed service with the default data directory, current releases switch to the service user before opening any state. Upgrading is enough to get this. If an older binary was run as root and left root-owned files, stop p0server, run `sudo chown -R p0server:p0server /var/lib/p0server`, then start it again. Run `p0s --help` or `p0s COMMAND --help` for usage.

The unit restricts filesystem writes to its state directory, its Caddy snippet and private temporary files. Docker access still gives administrators effective root control of the VPS. Custom state or Caddy snippet paths also need a systemd override for `ReadWritePaths`; Caddy imports under home directories are hidden from the service.

## Uninstall

Remove deployed apps in the panel first if you want their containers and routes removed. Stopping p0server alone leaves app containers running.

```sh
sudo systemctl disable --now p0server-update.path
sudo systemctl stop p0server-update.service
sudo systemctl disable --now p0server
sudo rm /etc/systemd/system/p0server.service /etc/systemd/system/p0server-update.service /etc/systemd/system/p0server-update.path /usr/local/bin/p0s
sudo rm -r /usr/local/lib/p0server
sudo systemctl daemon-reload
sudo rm /etc/caddy/conf.d/p0server.caddy
sudo systemctl reload caddy
```

This keeps your state and backups for recovery, and leaves Docker, Caddy and unrelated containers installed. To permanently discard credentials and deployment history, also remove `/var/lib/p0server`, `/var/lib/p0server-updater` and `/var/backups/p0server`, then delete the `p0server` system user and group. Remove the Caddy import line only if no other snippets use it.

## Deploy and operate apps

Enter an app name and an image such as `traefik/whoami` in the dashboard. If the image exposes a TCP port, you can leave the port blank. Otherwise enter the app's listening port. You can choose a subdomain or accept the app name. A subdomain is one or two lowercase names, such as `web` or `api.shop`, and must be unique. The admin hostname is reserved.

### Use your own domain

1. At your DNS provider, check the existing records for the exact hostname. For example, to serve `shop.example.org` on a server with base domain `apps.example.com`, point a CNAME for `shop.example.org` at `cname.apps.example.com`. The wildcard DNS record covers this reserved target. Alternatively, use an A or AAAA record pointing at the server.
2. With TLS enabled, sign in to the **p0server portal**, open the app, and choose **Settings → Custom domains**. Enter the hostname and choose **Add domain**. Caddy provisions HTTPS once DNS resolves and the server is reachable on ports 80 and 443.

In p0code, **Settings → Deploy** manages the connection. Ask the agent to use `deploy_domains` to read the mapped app’s generated address, attached hostnames and portal link. In **No project**, this uses the current thread’s app. The agent can prompt you with a suggested CNAME when it can determine the base domain. This lookup leaves DNS and app settings unchanged. An attached hostname alone does not confirm working DNS or TLS.

The generated address stays active. All domains use the same app and sign-in policy. Agents and API tokens can change these routes too. Removing a domain leaves DNS unchanged and signs visitors out of the protected app on all its addresses. Remove custom domains before disabling TLS.

#### Find the app behind a hostname over SSH

Run `sudo -u p0server p0s routes shop.example.org` to look up an exact hostname. Omit the hostname to list the panel, generated addresses and custom domains. For scripts, use `p0s routes --json [HOSTNAME]`. An unmatched hostname returns an empty array.

The results show the saved owner and sign-in setting. **Cloudflare only** applies to custom domains, so check the generated address too. This command works with the panel stopped. It reads p0server’s saved configuration and skips live DNS, certificate and Caddy checks.

#### Check that a domain works

Each domain under **Custom domains** shows whether its DNS points to this server and whether HTTPS works. If something is wrong, it says what to fix. The check repeats every 30 seconds while the page is open. Choose **Check now** to repeat it sooner. New DNS records can take a few minutes to appear.

In p0code, open **Deploy → Domains** in Thread details and choose **Check domains**. A Full access agent can use `deploy_change_domain` to add or remove a hostname. You still manage the DNS record yourself.

With a deploy token, use `GET /api/deploy/docker/apps/{name}/domains` to check the app. Send `{"action":"add-domain","domain":"shop.example.org"}` or the corresponding `remove-domain` action to `POST /api/deploy/docker/apps/{name}/actions`. To require Cloudflare, send `{"action":"cloudflare-only","cloudflareOnly":true}` to the same endpoint.

A domain behind Cloudflare’s proxy hides where its record points. The check then confirms that Cloudflare can open the site and that this server holds a valid certificate for the name.

#### Use Cloudflare

If you use Cloudflare’s proxy, keep **Full (strict)** enabled. [Cloudflare error 525](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-525/) means the TLS handshake between Cloudflare and the origin failed. A missing certificate is one possible cause. Check that the exact hostname is attached to the intended app, that DNS and Cloudflare’s origin rules point to the correct server and TLS port, and that the origin receives the expected hostname via SNI. Check Caddy’s logs and certificate chain for that hostname. Keep proxy and access protections enabled while troubleshooting.

To block visitors who connect straight to your server, choose **Require Cloudflare** under **Custom domains**. The app then answers 403 on all its custom domains when a connection comes from outside Cloudflare’s published IP ranges. Plain HTTP still redirects to HTTPS. Agents and API tokens can turn this on, but turning it off needs the signed-in panel.

- **It does not replace sign-in.** Every Cloudflare customer shares those ranges, so a connection from them may not have passed your own Cloudflare rules. The generated address is not restricted either. Require sign-in if the app must stay private.
- **It needs the orange-cloud proxy connecting directly to Caddy.** With Cloudflare Tunnel, or another proxy in front of Caddy, connections arrive from that proxy’s address and every visitor gets 403.

The app keeps its address across lifecycle actions. A stopped app returns HTTP 503. If Docker briefly stops answering, running apps keep their routes for up to a minute. If an app's container was deleted outside p0server, choose **Redeploy** to recreate it, or **Remove**. Redeploy pulls the current image reference again. Rollback restores the preceding deployment using its local image and saved settings. Remove deletes the app’s container and route. Container files and anonymous volumes are discarded on replacement or removal, so add storage for anything the app must keep. p0server accepts images, runtime environment variables, storage folders and published ports, with Docker’s published port bound to loopback.

### Compare saved environment variables

If an app works in staging but fails in production, check for missing variable names over SSH. Replace `staging` and `production` with the app names on that server.

```sh
sudo -u p0server p0s env-keys staging
sudo -u p0server p0s env-keys staging production
```

With one app, the command lists all its saved names. With two apps, it shows only the names unique to each. For example, `Only in staging: API_URL` means production has no saved `API_URL`. An empty value counts as present. Add `--json` before the app names to get an array of names per app.

The command never prints or compares values. It reads the current saved settings without contacting Docker, so it excludes image defaults and variables injected by p0server, such as a linked database’s `DATABASE_URL`.

### Rolling deployments and rollback

For a web app using an automatic port, p0server keeps the current container serving while the replacement starts on a second port. It waits for a Docker health check or HTTP response, verifies the new route and switches Caddy. Only after saving that change does it ask the old container to stop. The app has ten seconds to finish requests before Docker forces it to exit. Allow enough memory for both versions to run together.

If startup or the switch fails, p0server keeps or restores the previous route. **Roll back** recreates the preceding version from its exact local Docker image, even if a registry tag such as `latest` has moved. Redeploying the same image and settings leaves that rollback available. Avoid pruning unused tagged images with `docker image prune -a`. Rollback does not undo database migrations or changes to files.

Apps with shared writable folders or direct public ports stop first to avoid two writers or a port conflict. Expect a brief interruption. If you fixed the local host port, choose another port or stop the app first.

### Find recent app changes over SSH

Run `sudo -u p0server p0s history` to see the 20 most recent changes across apps, newest first. Each row shows the UTC time, app, action and image. This works even when Docker or the panel is down.

```sh
sudo -u p0server p0s history --app shop --limit 5
sudo -u p0server p0s history --action rollback --json
```

Filters apply before the limit. The JSON array contains `app`, `action`, `image` and `at`. Each existing app keeps up to 20 changes. Failed deployments and removed apps do not appear.

### Keep app files

Every deploy, rollback, redeploy or variable change creates a new container and deletes the old one with its files. To keep a folder, open the app's **Settings → Storage**, add its path inside the container and choose **Save and restart**. For an app that writes a SQLite file to `/data/app.db`, add `/data`. The official Postgres images up to version 17 keep their data in `/var/lib/postgresql/data`, so that is the path to add. If an image declares a `VOLUME`, use exactly that path, because a volume declared deeper inside your folder is still discarded.

**The panel does not copy existing files.** For a folder with data, use the agent migration below or back up your files with `docker cp` before saving the change in the panel. A new volume does start with the files the image itself ships in that folder. If your app doesn't run as root, create the folder in its Dockerfile and give it to that user; otherwise the volume belongs to root and the app can't write to it.

An app can have up to 10 folders. You can also set them in the panel's deploy form for a new app, with `"storage": ["/data"]` in the deploy API body, or with `storage` in the MCP `deploy_app` tool. The list replaces the previous one, and leaving it out keeps the current folders.

For a first source deployment from p0code, ask the agent to pass `"storage": ["/data"]` to `deploy_project`. Once the deployment is ready, `deploy_status` lists the mounted folders in `live.storage`. An empty list means no folders are mounted. Older servers may omit this field and must be updated before accepting a storage request. Leave out `storage` on later deploys. To remove a mount, back up your data and use **Settings → Storage**.

### Preserve a folder on an existing app

Before redeploying, ask the agent to check `deploy_status` and run `deploy_add_storage` with the app name and folder, for example `{"app":"orders","path":"/data"}`. Full access in Default mode can add one folder per request to the app linked to the thread. Other modes wait for you to review the app, account and folder in **Settings → Deploy** in p0code. Choose **Approve and restart** to copy the folder without deploying a new build. Have the agent check that `live.storage` now includes `/data` before publishing. Update the p0code backend if the tool is missing.

On p0server's own MCP connection, use `add_app_storage` with `{"name":"orders","path":"/data"}`. A deploy token can also send `POST /api/deploy/docker/apps/orders/storage` with `{"path":"/data"}`.

**Back up anything you need outside that folder first.** The migration keeps other persistent mounts but replaces the container, discarding unrelated files. It cannot recover files deleted by an earlier deployment. The app goes offline while p0server copies the directory to a fresh volume and starts a replacement from the same image. This starts a stopped app too. Asking for an already mounted folder changes nothing.

The old container is kept until the replacement is ready. If copying or startup fails, p0server attempts to restore the original app. Check the app status before retrying. The path must be an existing directory inside the container. A saved volume for the same path blocks copying to prevent overwriting previous data. If you see that warning, back up and compare both copies before choosing which to keep. If the server lacks the migration tool, update p0server before redeploying.

Two containers never run on the same storage, because that can corrupt a database. An app with storage therefore goes offline during a deploy: p0server stops the old container, starts the new one and waits until it is ready. If the new one fails, p0server removes it and starts the old one again. Apps without storage keep serving until the new version is ready.

**Roll back** restores the image and variables, not the files. If a new version changed its database before it failed or you rolled back, the older version sees those changes. Changing storage doesn't replace the deployment that **Roll back** returns to.

### Find and back up app volumes

Each folder is a Docker volume whose name is shown under **Storage**. Over SSH, run `sudo -u p0server p0s storage` to see the app, container path and volume for every saved folder. Add `--app orders` to show one app or `--json` for an array of `app`, `path` and `volume` fields.

Use the same data directory as the service because its path determines the volume names. The command reads saved settings without checking Docker. It omits detached volumes. Removing a folder or the app keeps the volume, and an app with the same name and folder gets it back.

To back one up, stop the app in the panel so the files don't change, then run this with the volume's name and start the app again:

```sh
sudo docker run --rm -v p0code-myapp-0123456789ab:/data:ro -v "$PWD":/backup alpine tar czf /backup/myapp.tar.gz -C /data .
```

p0server never deletes these volumes. List them with `sudo docker volume ls --filter label=dev.p0code.deploy.app=myapp`. When you no longer need the files, remove the folder or the app first, then delete the volume for good with `sudo docker volume rm p0code-myapp-0123456789ab`.

p0server's readiness check applies to databases too. A database doesn't answer HTTP, so its image needs a Docker `HEALTHCHECK`. For Postgres, build from a Dockerfile such as:

```dockerfile
FROM postgres:17
HEALTHCHECK --interval=5s CMD pg_isready -h localhost -U postgres
```

### Check database access over SSH

Run `sudo -u p0server p0s databases` to see which apps are linked to each database. **Approved only** lists apps that can link but have no current link to that database. An approval can exist before the first deployment and can remain after you unlink or remove an app.

```sh
sudo -u p0server p0s databases --app orders
sudo -u p0server p0s databases --json
```

The app filter shows only that name's links and approvals. The JSON array includes `name`, `engine`, `kind`, `linkedApps` and `approvedOnly`. The command reads saved settings without printing credentials or checking live connections. See [Revoking access](../../apps/p0server/DATABASES.md#revoking-access) to remove an approval.

## Deploy from p0code

p0code can send a project folder to p0server, which builds it on the server and runs it at `https://<app>.<base domain>`. You don't need Docker or a registry on your own machine.

1. Sign in to the p0server panel and open **Settings → Connect p0code**. Click **Create pairing link** and copy the link. You can also run `sudo -u p0server p0s connect` over SSH to get a connection line for older versions.
2. In p0code, open **Settings → Deploy → Add deploy provider**, choose **Your server (p0server)** and paste the link or connection line. Verify the hostname and click **Link**.
3. With a project thread open, select **Deploy** in Thread details and choose **Deploy to <your server>**. The app is named after the project. Agents can deploy with `deploy_project` too. A project without a deploy target goes to your server when it is the only one linked.

Keep the link private. Whoever redeems it receives ongoing deploy access on this server. A pairing link works once for up to ten minutes. Signing out or creating another link from that session cancels an unused link. If the exchange fails, create a fresh link. The SSH command prints a reusable API token. To revoke access, use `p0s token list` and `p0s token revoke ID` on the server.

The rocket menu follows the deploy: the upload, the wait for another build, the build step it is on, the app starting, then the live address. If the build fails, the menu says which command failed and opens the build log.

Over SSH, use `p0s builds` to see recent project builds, newest first. This example finds the latest failed build for `shop` and shows which stage failed.

```sh
sudo -u p0server p0s builds --app shop --state failed --limit 1
```

Omit `--app` to search all apps. Filter by `queued`, `building`, `deploying`, `ready` or `failed`. Add `--json` for a JSON array. The command reads saved records even when the panel is offline. Uploads appear once queued, and an unfinished build can still appear active after a crash until the service restarts. Open the build in the panel for logs and error details.

While p0server pulls an image or waits for a replacement container to become ready, you can sign in and work on other apps. If a change to the same app is already in progress, wait for it to finish before retrying. Route changes still run one at a time. If the server configuration or hostname assignment changes during deployment, p0server can refuse the switch. Check the current settings before retrying.

Before starting a replacement, p0server records its container ID, app name, and previous container ID. After a restart it restores the saved routes first, then removes abandoned candidates that match the record and this server's Docker labels. If the app has storage and its old container was stopped for the replacement, p0server then starts that container again. Recovery preserves volumes. Older, unrecorded candidates newer than the saved deployment remain for manual inspection.

A new build only takes traffic once it is ready. If its image has a Docker `HEALTHCHECK`, a passing check is what counts. Without one, the new container must answer HTTP with a status below 500 at `/` within 60 seconds of starting. If it fails to build, crashes on start, listens on the wrong port or misses that window, the deploy fails and the previous version keeps serving (an app with [storage](#keep-app-files) is offline until its previous container has started again); the rocket menu says so. A 401, or a redirect to a sign-in page, counts as an answer as long as the final status is below 500. If your app's `/` legitimately answers 500 or above, or you want a stricter check, add a `HEALTHCHECK` to its Dockerfile that checks a path that works. Apps with no port are not checked this way: saving their variables, rolling back and redeploying work as before. The app's port is the one given when deploying it (the panel's deploy form; uploads from p0code don't set one), otherwise a `PORT` variable set on the app's page, otherwise the image's own `PORT`, otherwise its Dockerfile's `EXPOSE`. An image with none of these fails with a message saying how to set one. A deploy that would reuse a host port another running app holds fails without touching either app. Each app takes one upload at a time: deploying again while a build runs is refused until it finishes. If p0server restarts mid-build, that build is marked failed; deploy again.

p0code uses the project's Dockerfile. Without one, it writes `.p0code/Dockerfile` for Next.js, Node (with a `start` script, listening on `PORT`, which is 3000), a Vite or Create React App site (built, then served with routes falling back to `index.html`), or a static folder.

The upload never includes `.git`, `.env` and `.env.*` files, or `node_modules` folders, wherever they are in the project. `.env.example` and `.env.sample` are included, except in a static folder p0code serves as files. To ship one of the others on purpose, bring it back with a `!` line in `.dockerignore`, such as `!.env.production`. Everything else `.dockerignore` excludes stays behind too. A Vite or Create React App site bakes its `VITE_*` or `REACT_APP_*` values in when it builds, so variables set on the app's page never reach it; bring its env file back with a `!` line, such as `!.env.production`, if it holds only values meant to be public. p0code stops at 512 MB once packed, below the server's own 2 GiB limit, because it packs the project in memory first and a larger project almost always has build output or dependencies left in. It sends the upload's size, so the server sets aside only that much disk.

The generated Dockerfile is yours once written: p0code never overwrites it. Delete `.p0code/Dockerfile` to have the next deploy write a fresh one. p0server builds one project at a time and keeps the current and previous images of each app, so **Roll back** works without a registry.

Set an app's variables, such as `DATABASE_URL`, on its page in the web panel. They stay across deploys from p0code, unless a deploy passes its own variables (an agent can), which then replace the whole set. An upload never replaces an app deployed from a registry image: if the project's name is taken that way, p0server refuses the upload and you pick another app name.

Whoever holds the line `p0s connect` printed controls Docker on the server. To cut off a machine, run `p0s token list`, then `p0s token revoke <id>`.

API: `POST /api/deploy/docker/builds?name=<app>&dockerfile=<path>` with a tar or tar.gz build context as the body, plus an optional `X-Deploy-Env` header holding base64 JSON variables. It answers 202 with an image name. The server takes at most 2 GiB. Before reading the body it sets aside disk for it plus a 256 MiB margin: the `Content-Length` when the request sends one, otherwise the full 2 GiB, so send the length when you can. It answers 413 for a larger upload, 409 while that app already has an upload or deployment in progress, and 507 when the server lacks the disk space. Then `GET /api/deploy/docker/builds?image=<image>` reports `queued`, `building`, `deploying`, `ready` (with `url`) or `failed` (with `error`), with the newest 64 KiB of build output in `output` while it runs and after. Without `image`, it lists recent builds, newest first, filtered by `?name=` and without their output. Only API tokens can use these routes.

p0code's **Update machines** dialog also keeps linked p0server deploy servers on the target p0code release. Each server shows its current and target versions and finishes before this app restarts. A failed or unreachable deploy server does not stop the other updates. On older installations, run the installer once from a release with updater support to enable this.

## The web panel

- **Overview** charts CPU, memory and network for the last hour or day, and shows disk use and uptime. History is kept in memory, so restarting p0server starts the charts over.
- **Apps** deploys images. Each app has a page with logs, resource use, environment variables and a history of changes. Saving variables recreates the container from the same image; **Roll back** restores the previous ones. **Settings → Storage** lists the folders that survive deploys.
- **Containers** lists every container on the server. You can start, stop, restart and read logs for ones p0server did not deploy. It cannot remove them.
- **Sites** lists every name Caddy serves and checks each HTTPS certificate. Sites from your own Caddyfile are read only.

API tokens can deploy and control apps. Containers, sites, server statistics and the portal's environment and storage editors need a browser sign-in.

## Sign into the panel with OAuth

Set up a provider as described below, then add accounts under **Settings → Panel administrators**: verified emails, or GitHub usernames. The sign-in page then offers the provider as well as a pair code. There are no roles: every administrator has full control. The app visitor list never grants panel access, and an empty administrator list means pair codes only. Removing an administrator ends their sessions and revokes the MCP and deploy tokens they created while signed in with the provider. Tokens made from a pair-code session or over SSH are not tied to a person, and neither are MCP tokens made before this was recorded. They keep working after an administrator is removed. `p0s token list` shows each token's owner, or `no known owner`; revoke the ones you no longer trust. Pair codes keep working if the provider breaks.

## Require sign-in for an app

App sign-in needs TLS, a published admin hostname, and a provider. Sign in to the panel with a pairing code and copy the callback URL shown under **Settings**. It looks like `https://deploy.apps.example.com/auth/callback`.

- For **Google**, configure your project's audience and consent screen in Google Auth Platform. If your app is in testing, add the accounts that should be able to test it. Create an OAuth client of type **Web application** and paste the callback URL under **Authorized redirect URIs**. In p0server, choose **OpenID Connect**, enter `https://accounts.google.com` as the issuer, and paste the client ID and secret. [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)
- For **GitHub**, open **Settings → Developer settings → OAuth Apps** and register a new OAuth app. Use the admin portal URL as the homepage and paste the callback URL into **Authorization callback URL**. Generate a client secret, then choose **GitHub** in p0server and paste the client ID and secret. [Register a GitHub OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

Under **App visitors**, enter one allowed email address, email domain, or GitHub username per line in the corresponding field. Domains match exactly. For example, `example.com` does not include `team.example.com`. Only verified emails qualify, and an empty allow list blocks everyone. The saved client secret stays hidden. Leave the secret blank when editing the allow list to keep the existing secret.

Select **Require sign-in** when deploying, or on the app's page. The setting is off for new apps by default and stays in place across restarts, redeploys, and rollbacks. Users sign in separately for each app and can sign out at `/__p0s/logout` on that app. A successful sign-in opens the app's home page. Sessions expire after eight hours, when p0server restarts, or when the provider settings or either account list change. To remove the provider or clear the admin hostname, first turn off sign-in for all protected apps.

If you move the admin hostname or change the base domain, update the callback URL in your provider's settings and make sure TLS works at the new addresses. Users will need to sign in again. Protected apps stay gated while you make the change.

## Script the API

Create a token and save it when it is printed. Use `token list` to find an ID and `token revoke ID` to revoke it.

```sh
sudo -u p0server p0s token create --label ci
sudo -u p0server p0s token list
sudo -u p0server p0s token revoke ID
```

With a valid token in `P0S_TOKEN`, deploy through the HTTPS admin hostname.

```sh
curl --fail-with-body https://deploy.apps.example.com/api/deploy/docker/apps \
  -H "Authorization: Bearer $P0S_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"hello","source":{"_tag":"image","image":"traefik/whoami"},"port":80}'
```

Set `"requireSignIn": true` in the deploy body to enable sign-in. Omitting the field keeps the current setting on redeploy. To change the setting without rebuilding the container, send `{"action":"sign-in","requireSignIn":true}` to the app's actions endpoint.

Use `GET /api/deploy/docker/apps` to list apps, `GET /api/deploy/docker/apps/hello` to inspect (its `history` lists the app's last 20 changes, newest first, each with `action`, `image` and `at`), or append `/logs?lines=200` for logs. Send `{"action":"restart"}` to `POST /api/deploy/docker/apps/hello/actions` for a lifecycle action. A script can also exchange a fresh pairing code at `POST /api/auth/pair` with `{"code":"..."}` and read the `token` field. Use HTTPS or the local loopback listener for credentials.

## Traffic and firewall

Open an app’s **Traffic** tab. Analytics and the basic web application firewall (WAF) are independent and off by default. Changes apply to the app’s generated hostname and attached domains. They reload Caddy without rebuilding the app.

- **Analytics** shows request counts, distinct direct IPs, 403 responses, 5xx errors and the 20 busiest IPs with last-seen times. A 403 may come from the app itself. Refreshes every 15 seconds. The window covers up to 24 hours since enabling or restarting, limited to the latest 8,192 records shared across apps. Disabling and re-enabling starts a fresh window.
- **Country codes** are optional. Place a compatible GeoLite2 Country or GeoIP2 Country database at `/var/lib/p0server/country.mmdb` (or in your custom data directory), readable by p0server, and restart the service. Keep the database updated yourself. A dash means no match or no database. No IP is sent to a lookup service.
- **WAF** rejects requests to common private paths such as `/.env`, `/.git/` and `/.ssh/`, and the TRACE, TRACK and CONNECT methods. Add up to 64 IPs or canonical CIDR networks, one per line. The saved list only applies while the WAF is enabled. This is a basic request filter. Keep secrets outside the web root and continue validating requests in your app.

Both features use the peer that connects to Caddy. Behind a CDN or proxy, the recorded address may belong to that intermediary. Blocking it can block many visitors. Forwarded client headers are ignored.

Caddy sends filtered events over loopback UDP on the panel’s port (default 3780). p0server keeps only the hostname, IP, status and arrival time in a bounded memory buffer. Samples may be lost under load or injected by local processes. Use the counts as estimates. Enable collection only where appropriate for your visitors. Anyone with MCP access can see the IPs and change these settings.

Agents can read `app_traffic` with `{"name":"demo"}`. Use `configure_app_traffic` with `{"name":"demo","analytics":true,"waf":true}` to enable both, or `{"name":"demo","waf":false}` to turn off only the firewall. Omitted settings stay unchanged. Supplying `blockedIps` replaces the entire list, and `[]` clears it.

### Optional CrowdSec protection

CrowdSec is off by default. The server operator can enable it for every proxied app, including attached domains, and the public admin hostname, including API and MCP requests. The per-app WAF still runs first. CrowdSec runs before sign-in and proxying. HTTP redirects, unavailable-app responses and direct connections to the loopback panel stay unchanged.

- `ip` enforces IP decisions from the CrowdSec Local API (LAPI).
- `appsec` adds request inspection by the CrowdSec AppSec component. It sends request headers, URLs and up to the configured number of body bytes to that service. These can include session cookies, tokens and uploaded source. Secure the service and its logs accordingly. The [bouncer](https://github.com/hslatman/caddy-crowdsec-bouncer/blob/main/internal/core/appsec.go) skips bodies for HTTP/2 and later requests without a known length. Larger uploads continue to the app after inspection of the initial bytes.

Behind a CDN or load balancer, [configure trusted proxies](https://github.com/hslatman/caddy-crowdsec-bouncer#client-ip) in Caddy for the bouncer. Trust only your proxy’s actual addresses to avoid blocking shared proxy IPs or accepting spoofed client addresses.

Install the [CrowdSec Security Engine](https://docs.crowdsec.net/docs/getting_started/install_crowdsec/) on the same host. For request inspection, follow the [AppSec setup](https://docs.crowdsec.net/docs/appsec/quickstart/general_setup/) to install the virtual patching and generic rules collections, configure the AppSec listener and restart CrowdSec. Keep LAPI and AppSec on loopback.

Use a Caddy build with the [community CrowdSec bouncer](https://github.com/hslatman/caddy-crowdsec-bouncer#configuration). With [xcaddy](https://github.com/caddyserver/xcaddy), build both modules and register a dedicated key on the server.

```sh
xcaddy build --with github.com/hslatman/caddy-crowdsec-bouncer/http --with github.com/hslatman/caddy-crowdsec-bouncer/appsec
sudo cscli bouncers add p0server-caddy
```

Install the resulting binary for both the Caddy service and the `caddy` command used by p0server. Keep it updated when upgrading Caddy. In a root-owned file at `/etc/caddy/p0server-crowdsec-key`, write a single line `api_key KEY` with the printed key. Allow read access only to root and the Caddy and p0server service users. Protect Caddy’s admin API, saved configuration and `caddy adapt` output because they can expose the key.

Merge the following into the global options block at the top of `/etc/caddy/Caddyfile`. Keep the existing p0server snippet import. Adjust the ports for your installation. Both addresses must use HTTP with an explicit numeric loopback address and port. For IP decisions alone, omit the two `appsec_` lines.

```caddyfile
{
    crowdsec {
        api_url http://127.0.0.1:8080/
        import /etc/caddy/p0server-crowdsec-key
        appsec_url http://127.0.0.1:7422
        appsec_max_body_bytes 65536
    }
}
```

Validate the Caddyfile, restart Caddy to load the new binary and check the bouncer before enabling protection. Keep shell access available. Under the module defaults an AppSec outage can block public access, including the panel. A successful Caddy reload alone does not confirm LAPI connectivity.

```sh
sudo -u p0server caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl restart caddy
sudo caddy crowdsec health
sudo -u p0server p0s config set crowdsec appsec
```

Use `sudo -u p0server p0s config set crowdsec ip` for IP decisions alone. Run `sudo -u p0server p0s config set crowdsec off` **before** removing the global block, key or modules. Changes reload routes immediately. The `app_traffic` response includes the active `crowdsec` mode when enabled. MCP cannot change this server-wide setting.

## Publish from an AI agent over MCP

p0server serves Streamable HTTP at `/mcp` independently of p0code. Use a client that supports custom authorization headers.

1. In the p0server panel, open **Settings → Connect an MCP client**. Copy the URL, name the client and click **Create MCP token**.
2. Copy the token into your client's secret store before clicking **Done**. For a raw HTTP header, use **Copy header value** and name the header `Authorization`. For clients that add the Bearer prefix themselves, use **Copy token**.
3. Connect and try `list_apps`. The examples below assume the token is available as `P0S_TOKEN`. JSON variable expansion depends on the client.

Give each trusted client a separate token. It grants all tools across all apps, including removal, until revoked. It cannot sign into the panel or call the deploy REST API. Choose **Revoke** beside a client to block its next request, or use `p0s token revoke ID` over SSH. Existing general deploy tokens still work with MCP and are managed separately through the CLI.

The tools are `list_apps`, `deploy_app`, [`add_app_storage`](#preserve-a-folder-on-an-existing-app), `app_status`, `app_logs`, `app_action` (redeploy, rollback, start, stop, remove), `app_domains`, `configure_app_domains`, `app_traffic`, `configure_app_traffic`, [`list_databases` and `link_database`](../../apps/p0server/DATABASES.md), [`request_public_port` and `public_port_status`](public-ports.md). They call the same handlers as the HTTP API, so validation, rollbacks, Caddy routes and sign-in settings behave exactly as they do in the panel.

Register it with Claude Code:

```sh
claude mcp add --transport http p0s https://deploy.apps.example.com/mcp \
  --header "Authorization: Bearer $P0S_TOKEN"
```

Or add it to another client's JSON configuration:

```json
{
  "mcpServers": {
    "p0s": {
      "type": "http",
      "url": "https://deploy.apps.example.com/mcp",
      "headers": { "Authorization": "Bearer ${P0S_TOKEN}" }
    }
  }
}
```

Settings in the panel shows this URL with a copy button once an admin hostname is set. A local listener works too, at `http://127.0.0.1:3780/mcp`.

## Local state

The default data directory is `/var/lib/p0server`. Run CLI commands as the service user. State is readable only by that user and root. It stores hashes for credentials, the OAuth client secret, and app environment values for rollback and redeploy. Use `--data-dir` or `P0S_DATA_DIR` consistently for the CLI and daemon if you choose a different directory. Custom Caddy paths can be set with `p0s serve --caddy-snippet PATH --caddy-config PATH`. Create the writable snippet and add its import before first starting the daemon with those paths.

Anyone with a p0server token or admin session can run Docker images on the VPS. Treat this as privileged access and deploy images you trust.
