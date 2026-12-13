# Deploy Docker images with p0server

p0server is a standalone deployment service for a Linux VPS. It runs prebuilt Docker images and uses your existing Caddy instance to give each app its own address. The executable is called `p0s`.

## Install

You need Docker and Caddy running under systemd. Point a wildcard DNS record such as `*.apps.example.com` at the VPS. Add this line to your main Caddyfile if it is missing.

```caddyfile
import /etc/caddy/conf.d/*.caddy
```

Caddy’s admin endpoint must be enabled and reachable locally. The `p0server` user needs to be able to read the main Caddyfile and any imports it uses. For public HTTPS, ensure Caddy can obtain certificates for the chosen hostnames.

Build on a machine with Go 1.27.1 and the repo's Node and pnpm setup, after `pnpm install`. From the repo root, run the command for your VPS architecture.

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

## Deploy from p0code

p0code can send a project folder to p0server, which builds it on the server and runs it at `https://<app>.<base domain>`. You don't need Docker or a registry on your own machine.

1. On the server, run `sudo -u p0server p0s connect`. It prints one line: the panel address and a new API token.
2. In p0code, open **Settings → Deploy → Add**, choose **Your server (p0server)** and paste that line.
3. In a thread, open the rocket menu and choose **Deploy to <your server>**. The app is named after the project. Agents can deploy with `deploy_project` too. A project without a deploy target goes to your server when it is the only one linked.

p0code uses the project's Dockerfile. Without one, it writes `.p0code/Dockerfile` for Next.js, Node (with a `start` script) or a static folder. Files that `.dockerignore` excludes are never uploaded, and neither are `.git`, `.env` or `node_modules` when p0code wrote the Dockerfile. The upload is limited to 512 MB once packed. p0server builds one project at a time and keeps the current and previous images of each app, so **Roll back** works without a registry.

Set an app's variables, such as `DATABASE_URL`, on its page in the web panel. They stay across deploys from p0code, unless a deploy passes its own variables (an agent can), which then replace the whole set. An upload never replaces an app deployed from a registry image: if the project's name is taken that way, p0server refuses the upload and you pick another app name.

Whoever holds the line `p0s connect` printed controls Docker on the server. To cut off a machine, run `p0s token list`, then `p0s token revoke <id>`.

API: `POST /api/deploy/docker/builds?name=<app>&dockerfile=<path>` with a tar or tar.gz build context as the body, plus an optional `X-Deploy-Env` header holding base64 JSON variables. It answers 202 with an image name. Then `GET /api/deploy/docker/builds?image=<image>` reports `queued`, `building`, `deploying`, `ready` (with `url`) or `failed` (with `error` and the end of the build output). Only API tokens can use these routes.

## The web panel

- **Overview** charts CPU, memory and network for the last hour or day, and shows disk use and uptime. History is kept in memory, so restarting p0server starts the charts over.
- **Apps** deploys images. Each app has a page with logs, resource use, environment variables and a history of changes. Saving variables recreates the container from the same image; **Roll back** restores the previous ones.
- **Containers** lists every container on the server. You can start, stop, restart and read logs for ones p0server did not deploy. It cannot remove them.
- **Sites** lists every name Caddy serves and checks each HTTPS certificate. Sites from your own Caddyfile are read only.

API tokens can deploy and control apps. Containers, sites, server statistics and the portal's environment editor need a browser sign-in.

## Sign into the panel with OAuth

Set up a provider as described below, then add accounts under **Settings → Panel administrators**: verified emails, or GitHub usernames. The sign-in page then offers the provider as well as a pair code. There are no roles: every administrator has full control. The app visitor list never grants panel access, and an empty administrator list means pair codes only. Removing an administrator ends their sessions. Pair codes keep working if the provider breaks.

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

Use `GET /api/deploy/docker/apps` to list apps, `GET /api/deploy/docker/apps/hello` to inspect, or append `/logs?lines=200` for logs. Send `{"action":"restart"}` to `POST /api/deploy/docker/apps/hello/actions` for a lifecycle action. A script can also exchange a fresh pairing code at `POST /api/auth/pair` with `{"code":"..."}` and read the `token` field. Use HTTPS or the local loopback listener for credentials.

## Publish from an AI agent over MCP

The same server speaks MCP over streamable HTTP at `/mcp`, so any MCP client can deploy without p0code. It uses the deploy API tokens, not the panel sign-in cookie: send one as an `Authorization: Bearer` header and keep the panel login to yourself.

The tools are `list_apps`, `deploy_app`, `app_status`, `app_logs` and `app_action` (redeploy, rollback, start, stop, remove). They call the same handlers as the HTTP API, so validation, rollbacks, Caddy routes and sign-in settings behave exactly as they do in the panel.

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
