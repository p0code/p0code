# Docker deploys

Run apps as containers on an environment's own Docker Engine: from an image such as `nginx:1.27`, or
by building a project's Dockerfile. You can manage them from **Settings → Deploy**, over the HTTP
API, over a linked environment or relay connection, and from agents.

## Choose a server

For a new container deploy, open **Settings → Deploy**, choose **Add deploy provider**, then
**Your server (p0server)**. Paste a [pairing link](./p0server.md#deploy-from-p0code) or the connection line from `p0s connect`. For servers you manage
through SSH, choose **Remote server (SSH)** instead.

For Docker, select **Docker** and choose **Enable Docker plugin** or **Connect Docker**.
p0code ships the plugin and uses the engine already selected by the deploy host's Docker CLI.
If `docker context show` prints `orbstack`, p0code uses OrbStack with that configuration.
Run `docker info` as the user running the p0code server to confirm which engine answers.

You can also choose **Set up** in **Settings → Plugins → Shop**. Both paths check the engine
and reuse the same Docker account. Turning off the plugin disables Docker deploys, the local
Docker API and the Docker agent tools.

## Before you start

p0code drives Docker through the `docker` command, the same way a terminal does, so `DOCKER_HOST`
and Docker contexts apply. The server needs:

- **The Docker CLI on the server's PATH, and an Engine it can reach.** On Debian, install Docker
  Engine from Docker's apt repository (`docker-ce`, `docker-ce-cli`, `containerd.io` and
  `docker-buildx-plugin`) or Debian's own `docker.io` package, then add the account p0code runs as to
  the `docker` group and start a new session for it:

  ```sh
  sudo apt-get install docker.io
  sudo usermod -aG docker "$USER"
  docker version   # run as that account: both Client and Server should answer
  ```

  When p0code runs as a systemd service, restart the service after the group change, and make sure
  its `PATH` includes the folder that holds `docker` (usually `/usr/bin`).

- **The Engine on the same host as the p0code server.** Apps publish their port on the Docker
  host's `127.0.0.1`, and the app's local URL is that loopback address. With `DOCKER_HOST` or a
  context pointing at another machine, the containers run there and the local URL does not reach
  them from the p0code host. Docker Desktop forwards loopback ports to the Mac or Windows host, so it
  works as is.

## Deploy an app

In the Docker account, choose **Deploy app**, give it a name (lowercase letters, digits, and
dashes), and pick an image or a project's Dockerfile. Deploying the same name again replaces that
app's container; the variables and port stay unless you pass new ones.

A port you set yourself, the container port or the host port, stays pinned through every
redeploy and roll back until you deploy with a different one. A port you left out stays automatic:
the container port follows the image's first `EXPOSE`, so rolling back to an image that exposed
another port uses that one, and Docker picks the host port. A running app keeps its
Docker-picked host port, and with it its local URL, while the container port stays the same; a
stopped app gets a fresh one.

### Replacing a running app

A deploy, redeploy or roll back never removes the app's current container until the new one has
started. The current container is set aside, and stopped first only when the new one needs the same
host port. The new container then has to stay running without restarting for a few seconds. If
its image has a `HEALTHCHECK`, it has to report healthy within 60 seconds; failing the check, or
still starting when that time runs out, counts as a failed start. When the new container crashes,
restarts or fails its health check, p0code removes it, puts the previous container back (starting it
again if it was stopped for the port), and the deploy fails with the exit code and the new
container's last log lines. A first deploy that fails this way leaves no container behind.

Each app runs as a container named `p0code-<name>`, restarts unless you stop it, and publishes its
port on `127.0.0.1` only. To reach it from another device, forward that port the way you share any
other local port. Apps can use the network but never get host folders, host networking, or
privileged mode.

From an app's menu you can **Redeploy** (pull the image again or rebuild the Dockerfile), **Roll
back** to the image it ran before, **Stop**, **Start**, or **Remove** it. Removing deletes the
container and the images p0code built for it; pulled images stay. p0code only manages containers it
created, so your other containers are never listed or changed.

A project mapped to a Docker app under the project's Deploy settings builds that project's
Dockerfile when you deploy it, like any other deploy provider.

## Deploy a project in one click

With a project thread open, choose **Deploy** in Thread details to see the latest
deployment's state and URL. Choose **Deploy again**, **Logs** or **Roll back** without leaving
the thread. Projects with no target yet can deploy to a linked p0server. Environments with an
existing local Docker account also offer **Deploy with Docker**, which maps the project to an app
named after it and deploys the working tree. The same Docker shortcut is on the project's page
under **Settings → Projects**.

When a project has no Dockerfile, p0code writes `.p0code/Dockerfile` from what it finds and builds
that, after checking that Docker is on and reachable. It also writes
`.p0code/Dockerfile.dockerignore` so host `node_modules`, `.git`, `.next` and `.env*` files never leak into
the image (a project that builds keeps `.env.example` and `.env.sample`); that ignore file is refreshed on later deploys (once it carries p0code's header) and
keeps the patterns from your own root `.dockerignore`. It understands Next.js, Node apps with a
`start` script, Vite and Create React App sites (built, then served by nginx with routes falling
back to `index.html`), plain static folders, and `yarn.lock` besides `bun.lock`, `pnpm-lock.yaml` and
`package-lock.json`. A static folder is served as-is only when it has no build script; package
files, `.npmrc` and lockfiles are left out of that image. Edit or delete the generated
Dockerfile whenever you like — a Dockerfile you wrote is always used instead. p0code never
overwrites the generated Dockerfile, so delete it to get a fresh one on the next deploy. With the
generated Dockerfile, `.env` files at any depth stay out of the image, except `.env.example` and
`.env.sample` in a project that builds; add a `!` line such as `!.env.production` to your
`.dockerignore` to ship one on purpose. With a Dockerfile you wrote, local Docker sees exactly what
your own `.dockerignore` lets through, so list `.env*` there.

Roll back on the header button restores Docker's previous image. Docker and p0server keep only the
previous image, so their deploys offer **Roll back**; providers that can target a specific
deployment offer **Roll back to this**.

## Remote servers over SSH

Add **Remote server (SSH)** under **Settings → Deploy** to build a project on this machine and ship
it over SSH to the servers in its `p0deploy.json`. [p0deploy](../packages/p0deploy/README.md) builds
`<app>:<git sha>`, copies the image to each target, waits for the new container to be healthy behind
Traefik, and keeps the previous container for rollback. Choose **Enable SSH deployments** once per machine. This checks for the `ssh` command
and saves the provider without contacting a host. Map the project to **Servers in p0deploy.json**
to deploy using the existing SSH configuration.

```sh
p0deploy ssh setup deploy@your-server
p0deploy init --host deploy@your-server --domain app.example.com
p0deploy server init deploy@your-server --email you@example.com
```

Commit `p0deploy.json` with the rest of the project so a deploy from any checkout targets the same
servers. Variables come from each target's `envFile` or `forwardEnv`; the provider's **Env vars**
button explains this instead of writing variables into the config.

Remote status and logs require the same `p0deploy.json` settings that were used for the deployment. If you edit the settings, restore them to inspect the original deployment or deploy again to use the new settings. Older deployments without a saved configuration fingerprint require a new deployment for remote status and logs. Rollback still uses its own approval.

## AI-hosted pages

**Claude Artifacts** and **ChatGPT sites** publish a project's static output through an agent on
that provider. They need a Claude or Codex account under **Settings → Providers**; when no account
is set up, or its usage limit is reached, the provider is unavailable and says why. Choose the
provider account by name when linking; each deploy account remembers that choice and publishes
through it. You can link different provider accounts separately. Linking one maps
**Published site** for a project, and deploying starts a thread that builds the static files,
publishes them and returns the public URL to the deployment. These providers are static-only: there
is no server, database or runtime process.

## HTTP API

Scripts and CI use the same API with a bearer token that holds the `deploy:operate` permission.
Issue one on the host:

```sh
p0 auth session issue --scope deploy:operate
```

```sh
TOKEN=...            # from the command above
HOST=https://your-environment   # the address your clients connect to

# Deploy (or replace) an app from an image
curl -X POST "$HOST/api/deploy/docker/apps" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"web","source":{"_tag":"image","image":"nginx:1.27"},"env":{"MODE":"prod"}}'

# Build a project's Dockerfile instead
#   "source":{"_tag":"project","projectId":"<project id>","directory":"api"}

curl -H "Authorization: Bearer $TOKEN" "$HOST/api/deploy/docker/apps"            # list
curl -H "Authorization: Bearer $TOKEN" "$HOST/api/deploy/docker/apps/web"        # health and usage
curl -H "Authorization: Bearer $TOKEN" "$HOST/api/deploy/docker/apps/web/logs?lines=100"

# redeploy, rollback, start, stop or remove
curl -X POST "$HOST/api/deploy/docker/apps/web/actions" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"redeploy"}'
```

Every route, including reads, needs `deploy:operate`, because container logs and variables can hold
an app's secrets. New standard pairings and clients that already had terminal access get it; give
it to a narrower token only when that token may run containers on the machine.

## Agents

Agents get four tools: `docker_list`, `docker_inspect` (state, health check results, CPU, memory,
network, and the newest log lines), `docker_deploy`, and `docker_control`. All four need a thread
with Full access, because containers run outside its sandbox and their logs can hold secrets. Pass
`environmentId` to work with a linked environment's Docker apps; that also needs a link with full
access. Reaching a Docker app through Settings → Deploy needs `deploy:operate` too.

Any mapped provider can also be deployed from a thread: `deploy_project` deploys the project to the
app linked in **Project settings → Deploy** (with an approval request when the thread is below Full access),
`deploy_status` reports the newest deployment and its live URL, `deploy_logs` returns its log lines
(Full access only, for the calling thread's own project), and `deploy_rollback` restores an earlier
deployment (also held for approval below Full access). Tell the agent "deploy this" and it can use
the same target as the Deploy button.

### Deploy from No project

When you ask an agent to deploy a No project thread to p0server or Docker, p0code gives that thread its own app. Ask the agent to “deploy this as gb10” to set `appName` on the first deployment request. This selects the app name and generated hostname. Use 1–48 lowercase letters, digits or internal hyphens. The name `scratch` is reserved. An explicitly requested name that is already taken causes the request to fail.

If you omit `appName`, the initial name uses the thread title and a short thread ID, for example `weather-dashboard-a1b2c3d4`. Choose a title suitable for a public URL before the first deploy. If the name is taken, p0code adds a number.

Renaming the thread or clearing old deployment history does not change the assigned app on that account. Other threads get separate apps even when their titles match. The old shared `scratch` app stays untouched. To manage an explicit project-wide target, move the thread into a project.
