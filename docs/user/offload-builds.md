# Build elsewhere and deploy to p0server

If your server struggles to build an app, build on your computer, a connected machine or GitHub Actions. The builder pushes the image to a registry. [p0server](./p0server.md) pulls that exact version and starts the app. The server still needs enough space and memory to run it.

## Prepare the app and registry

1. Copy [offload-build.mjs](../p0server/offload-build.mjs) into your app as `scripts/offload-build.mjs`. Use Node.js 22 or later. For builds, install Docker with Buildx and run `docker login ghcr.io` on the machine running the helper. Replace `ghcr.io/acme/web` below with a lowercase repository you can push to.
2. Run these commands from your app directory. Use the project's Dockerfile or pass `--file .p0code/Dockerfile` if p0code already generated one. Use `--context DIR` to change the build directory. File paths are relative to the directory you run the command in.
3. Check your **`.dockerignore`** before building. Docker sends the context directly to the builder. Exclude Git history, credentials, `.env` files and private configuration. Use only a trusted builder.
4. For a private image, give the p0server service account read access on each host. With the standard installation, run `sudo -H -u p0server docker login ghcr.io -u YOUR_USERNAME` on the host and supply a pull-only credential at the prompt. Keep the registry's write credential on the build machine.

Save a non-secret `p0server.json` in the app directory. Use the existing app name to replace it and set the port the container listens on.

```json
{
  "name": "web",
  "port": 3000
}
```

This file accepts the [image deployment settings](./p0server.md#script-the-api). The helper replaces `source` with the published image. Omit `env`, `hostPort`, `storage`, `subdomain` and `requireSignIn` to retain their current values. Sending `env` replaces the whole variable map, and `storage: []` detaches existing storage. A changed image triggers port detection unless you supply `port`. Keep runtime secrets on the host. If you supply variables in your JSON, keep that file outside the build directory and version control.

## Build and deploy from your computer

[Create a p0server token](./p0server.md#script-the-api) and load it into `P0S_TOKEN` through your secret manager. Set `P0S_URL` to the trusted HTTPS admin origin using a DNS name or IPv4 address and an optional port. Paths, embedded credentials and redirects are rejected.

```sh
export P0S_URL=https://deploy.apps.example.com
node scripts/offload-build.mjs --app p0server.json \
  --image "ghcr.io/acme/web:$(git rev-parse HEAD)" --platform linux/amd64
```

Buildx builds the files on disk, including local changes. Use a clean checkout when tagging by commit. Check `docker buildx ls` for the selected builder and supported platforms. To choose a local builder explicitly, add `--builder` followed by its name. Choose the **server's** architecture, for example `linux/arm64` for an ARM host. Without `--platform`, Buildx uses its default.

The command prints a single `ghcr.io/acme/web@sha256:…` line after p0server confirms the deployment. Open the app in p0server to check it or use **Roll back**. If the request times out, check the running version before retrying. The helper suppresses raw build logs and server error bodies to keep sensitive values out of logs.

## Use a connected machine

**With p0code**, [link the build machine](./remote-access.md) and open the app there. You can also ask a linked agent to check out a specific commit, run the build-only command below and return the single image reference. Check the checkout and Docker login on that machine first. It needs registry push access only. Keep `P0S_TOKEN` on your deployment machine and out of chat.

```sh
node scripts/offload-build.mjs --build-only \
  --image "ghcr.io/acme/web:$(git rev-parse HEAD)" --platform linux/amd64
```

**With a named Buildx builder**, keep your checkout here and send the build context to a remote Docker engine. If needed, create a builder once using an SSH host you trust. A p0code link alone doesn't configure Docker over SSH.

```sh
docker buildx create --name build-box --driver docker-container ssh://builder@build.example.com
IMAGE=$(node scripts/offload-build.mjs --builder build-box --build-only \
  --image "ghcr.io/acme/web:$(git rev-parse HEAD)" --platform linux/amd64)
```

On the deployment machine, set `IMAGE` to the returned reference if it came from another machine. With `P0S_URL` and `P0S_TOKEN` set, deploy it without Docker or another build.

```sh
node scripts/offload-build.mjs --deploy-only --app p0server.json --image "$IMAGE"
```

For multiple regions, pass that same digest to every destination. For a mix of architectures, use a builder that supports both and pass `--platform linux/amd64,linux/arm64` in a single build. Keep the published version available in your registry for redeploys.

## Reuse a deployment preset

For repeat releases of an existing app, keep a JSON file per environment, such as `production.json`. A preset replaces `--app`. It fixes the Buildx builder, Linux platforms, registry repository, app name, container port and one to eight named destinations. The optional `hostname` checks that the selected app has that generated address or custom domain.

```json
{
  "builder": "build-box",
  "platform": "linux/amd64,linux/arm64",
  "repository": "ghcr.io/acme/web",
  "app": "web",
  "port": 3000,
  "hostname": "shop.example.com",
  "regions": {
    "eu": "https://eu-admin.example.com",
    "us": "https://us-admin.example.com"
  }
}
```

Keep credentials and runtime variables out of presets. Review the builder and repository before sending your code. Selecting a preset alone validates it and prints a local preview without contacting Docker or any server.

```sh
node scripts/offload-build.mjs --preset production.json
```

Check the named builder on the build machine with `docker buildx ls`. Build and push once, keeping the returned digest.

```sh
IMAGE=$(node scripts/offload-build.mjs --preset production.json --build-only --tag "$(git rev-parse HEAD)")
```

On the deployment machine, load the EU host's `P0S_TOKEN` from your secret manager and set its trusted address independently. Pass the pinned image reference as `IMAGE` if the build ran elsewhere.

```sh
export P0S_URL=https://eu-admin.example.com
node scripts/offload-build.mjs --preset production.json --deploy-only --region eu --image "$IMAGE"
```

The helper checks the repository and admin origin before sending credentials. It reads the existing app and checks the hostname, then deploys only to the selected region. Avoid concurrent edits because the check and deployment are separate requests. Verify the app before repeating the deploy command with another region and its own URL and token.

[Attach custom domains in the portal](./p0server.md#use-your-own-domain). The helper leaves DNS and load balancing unchanged. Verify public DNS, HTTPS and routing separately. For relay-managed rollouts, use the [multi-region plugin](./multi-region.md) with the same image digest instead of separate deploy commands.

## Build with GitHub Actions

1. Copy [the workflow](../p0server/offload-build.yml) to `.github/workflows/offload-build.yml` in **your app repository**, with the helper and `p0server.json` at the paths above. The example builds for Linux AMD64 and publishes to `ghcr.io/owner/repo`. Allow the repository to write that package and give the host pull access.
2. Protect `main` and review changes to the workflow, helper, Dockerfile and app configuration. In GitHub, create a **production** environment, restrict deployment to `main` and configure any required reviewers. Add `P0S_URL` as an environment variable and `P0S_TOKEN` as an environment secret. The runner needs HTTPS access to that origin.
3. Push to `main`. The build job publishes with the repository's GitHub token. The separate production job receives the digest and exposes the p0server token only to the deploy step. Keep this workflow off pull request events.
