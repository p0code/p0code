# Deploy Docker images with p0server

p0server is a standalone deployment service for a Linux VPS. It runs prebuilt Docker images and uses your existing Caddy instance to give each app its own address. The executable is called `p0s`.

## Install

You need Docker and Caddy running under systemd. Point a wildcard DNS record such as `*.apps.example.com` at the VPS. Add this line to your main Caddyfile if it is missing.

```caddyfile
import /etc/caddy/conf.d/*.caddy
```

Caddy’s admin endpoint must be enabled and reachable locally. The `p0server` user needs to be able to read the main Caddyfile and any imports it uses. For public HTTPS, ensure Caddy can obtain certificates for the chosen hostnames.

Build on a machine with Go 1.27.1. From the repo root, run the command for your VPS architecture.

```sh
apps/p0server/scripts/build.sh arm64 /tmp/p0s-linux-arm64
apps/p0server/scripts/build.sh amd64 /tmp/p0s-linux-amd64
```

On the VPS, with the matching binary and the repo checkout available, run the following. Substitute your domain and use the amd64 filename if applicable.

```sh
sudo apps/p0server/scripts/install.sh /tmp/p0s-linux-arm64
sudo systemctl restart p0server
sudo -u p0server p0s config set base-domain apps.example.com
sudo -u p0server p0s config set tls on
sudo -u p0server p0s config set admin-subdomain deploy
sudo -u p0server p0s pair
```

Open the printed login URL and enter the code. The default code lifetime is ten minutes and each code works once. The browser session expires after 24 hours. The installer enables the service at boot and can be rerun for an upgrade. Restart the service after replacing the binary.

The service listens on `127.0.0.1:3780`. It owns `/etc/caddy/conf.d/p0server.caddy` and asks Caddy to validate and reload the main Caddyfile when routes change. Changing the base domain updates every app address. To disable TLS, first clear the admin subdomain with `sudo -u p0server p0s config set admin-subdomain ''`.

## Deploy and operate apps

Enter an app name and an image such as `traefik/whoami` in the dashboard. If the image exposes a TCP port, you can leave the port blank. Otherwise enter the app's listening port. You can choose a subdomain or accept the app name. A subdomain is one or two lowercase names, such as `web` or `api.shop`, and must be unique. The admin hostname is reserved.

The app keeps its address across lifecycle actions. A stopped app returns HTTP 503. Redeploy pulls the current image reference again. Rollback restores the preceding deployment using its local image and saved settings. Remove deletes the app’s container and route. Container files and anonymous volumes are discarded on replacement or removal. Plan app data storage outside the container. p0server accepts images, runtime environment variables and published ports, with Docker’s published port bound to loopback.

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

Use `GET /api/deploy/docker/apps` to list apps, `GET /api/deploy/docker/apps/hello` to inspect, or append `/logs?lines=200` for logs. Send `{"action":"restart"}` to `POST /api/deploy/docker/apps/hello/actions` for a lifecycle action. A script can also exchange a fresh pairing code at `POST /api/auth/pair` with `{"code":"..."}` and read the `token` field. Use HTTPS or the local loopback listener for credentials.

## Local state

The default data directory is `/var/lib/p0server`. Run CLI commands as the service user. State is readable only by that user and root. It stores hashes for credentials and stores app environment values for rollback and redeploy. Use `--data-dir` or `P0S_DATA_DIR` consistently for the CLI and daemon if you choose a different directory. Custom Caddy paths can be set with `p0s serve --caddy-snippet PATH --caddy-config PATH`. Create the writable snippet and add its import before first starting the daemon with those paths.

Anyone with a p0server token or admin session can run Docker images on the VPS. Treat this as privileged access and deploy images you trust.
