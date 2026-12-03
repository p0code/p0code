# Docker deploys

Run apps as containers on an environment's own Docker Engine: from an image such as `nginx:1.27`, or
by building a project's Dockerfile. You can manage them from **Settings → Deploy**, over the HTTP
API, over a linked environment or relay connection, and from agents.

## Turn it on

1. Install Docker on the machine that runs the environment (Docker Desktop, Docker Engine, OrbStack,
   or Colima). The server uses the `docker` CLI on its `PATH`, so `DOCKER_HOST` and Docker contexts
   work as they do in your terminal.
2. Open **Settings → Deploy**, choose **Add deploy provider**, then **Docker on this machine**.

Docker deploys stay off until you add Docker there, and switching the account off turns them off
again. Each environment has its own Docker apps, so pick the environment first.

## Deploy an app

In the Docker account, choose **Deploy app**, give it a name (lowercase letters, digits, and
dashes), and pick an image or a project's Dockerfile. Deploying the same name again replaces that
app's container; the variables and port stay unless you pass new ones.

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
