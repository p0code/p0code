# Deploy a project

Open **Settings → Deploy → Add deploy provider** on the machine that will deploy your project. Choose where the app should run.

- **Hosting services** connect a hosting account such as Vercel or Cloudflare.
- **Servers and containers** run apps on [p0server](./p0server.md), a server you reach over SSH, [Docker](./docker-deploys.md), or [Dokploy](./deploy-dokploy.md).
- **AI publishing** uses a Claude or Codex account from **Settings → Providers**. Deploying starts a separate Full access agent in your project to build and publish a public static site through Claude Artifacts or ChatGPT sites. Choose a different destination if your app needs a server, database or runtime variables.

Providers stay in these groups after you connect them. To add another account, select the same provider again. SSH and Docker each use one connection per machine.

## Choose who can use an account

New connections belong to the active profile. With no active profile, they are available in all profiles. Choose **Manage**, check the profiles that can deploy, then choose **Save changes**. If all current profiles are checked, **Also allow future profiles** gives new profiles access automatically. **Show all** lets you manage accounts from other profiles without switching your active profile.

Turn an account off to pause deployments and keep the project links and history. **Sign out** removes those links and that history from this environment. If a sign-in expires, use **Reconnect** to keep the links.

## Choose a target and deploy

In **Project settings → Deploy**, choose an app and a default environment. Linking an existing app saves the destination without publishing. Vercel previews get a test URL. An existing container app updates in place.

You can also ask a Full access agent to find an existing Vercel or Dokploy app and link it. For example, “Find the Vercel app linked to this repository and connect it. Leave the live site alone.” The agent can check the active profile for matches. A different target already linked to the project must be cleared in Project settings before switching.

When you're ready, use **Deploy** in Thread details or ask the agent to deploy. If the project has no target and exactly one p0server is linked and enabled, an agent deployment can use that server automatically. [No project threads](./docker-deploys.md#deploy-from-no-project) each get their own app on p0server or Docker.

Threads below Full access need your approval for deployments and rollbacks. Review the destination, source and any variable names the agent sets in **Project settings → Deploy**, or **Settings → Deploy** for No project threads. The agent can check progress and report the live URL. Reading logs requires Full access.

In **Logs**, filter for an error and turn on **Show surrounding lines** to see two lines before and after each match. **Copy** includes those lines once, even when nearby matches share them. Clear the filter to return to the full log.

To see open Dependabot alerts for projects you have deployed, turn on [Alerts for deployed projects](./source-control.md#alerts-for-deployed-projects-beta).

## Keep files when a p0server app updates

For a new app, tell the agent which container folders should persist on the first deployment. For an existing app, ask the agent to check `deploy_status` and use `deploy_add_storage` before deploying again. For example, “Keep the current files in /data across deployments. Confirm the mount before publishing.”

In Default mode, a Full access thread can add one folder per request. Other modes wait for your approval in **Settings → Deploy**. Check the account, app and path before choosing **Approve and restart**. You can decline without changing the app. Approval does not publish a new build. Have the agent verify the folder in `deploy_status` under `live.storage` before deploying. If `deploy_add_storage` is missing, update p0code on the machine running the thread.

p0server briefly takes the app offline, copies only the requested folder and recreates the container. This also starts a stopped app. Other persistent folders stay attached, but files elsewhere in the container can be lost. Back up any other files you need first. Asking for a folder already attached leaves the app alone. If the server needs an update or the copy fails, resolve the error before deploying. Adding storage cannot recover files lost in a previous deployment.

## Connect a custom domain on p0server

Open **Deploy** in Thread details and choose **Domains → Manage in p0server**. The same link appears under **Project settings → Deploy → Custom domains**. For a No project thread, open **Settings → Deploy → Deployments → Domains** on its deployment. Sign in to the server panel to attach the hostname. Check the suggested CNAME against your DNS provider's records.

Choose **Check domains** to check DNS and HTTPS again. Older servers show attached hostnames without a check result.

An agent can use `deploy_domains` to read the results and suggest a CNAME. With Full access, it can also use `deploy_change_domain` to attach or remove a hostname on the current app. You manage the DNS record at your DNS provider. If the site returns a [Cloudflare 525](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-525/), check the origin's certificate for that hostname before changing DNS.

## Build and run on separate machines

If the server has limited memory, [build on another machine or GitHub Actions](./offload-builds.md) and deploy the image by digest. To run that image on several servers, follow the [multi-region guide](./multi-region.md).
