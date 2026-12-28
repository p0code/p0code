# Sandboxes

## Run a snippet

In the web or desktop app, select a machine under **Settings → Environments → Sandboxing**.
Choose **Run code**, pick a provider and language, enter JavaScript, Python or shell code
and choose **Run**. You need an owner session on a server with code sandbox support.
The runner sends the snippet without uploading your project. Keep credentials out of it.

- **Local container** is the default. It needs no cloud subscription. It uses Docker’s
  default context on the selected machine, or local Podman on Linux when Docker
  doesn't have the image. It ignores your currently selected remote Docker context.
- **Organization** runs on an operator-selected Docker context. The organization
  can see the code and output. Use a host you trust.
- **Boat** uses a dedicated, existing [Boat VM](https://docs.boat.dev/quickstart).
  Its disk can persist and its credentials and network can be available to the code.
  The dialog asks you to approve possible charges each time. p0code never creates,
  stops or deletes the VM. Manage its lifetime and billing in Boat.

The [agent provider’s sandbox](./permission-modes.md#check-which-agents-are-sandboxed)
still governs ordinary agent commands. Changing the snippet destination leaves that
sandbox and your thread permissions unchanged.

### Prepare a runner

For Docker, preload the runtime images once on the chosen host. Change
`default` to the organization’s context name for a managed host.
For local Podman use `podman pull` with the same image names.

```sh
docker --context default pull docker.io/library/node:24-alpine
docker --context default pull docker.io/library/python:3.13-alpine
```

JavaScript and shell can also use a cached `node:24-bookworm`. Each run uses a
fresh non-root container with no external network, no project mounts, a read-only
root and temporary storage in `/tmp`. The engine must support resource limits.
Containers share the host kernel. Use a dedicated host for untrusted workloads.

For other providers, configure the p0code server process and restart it.

- Set `P0CODE_SANDBOX_ORG_CONTEXT` to a named Docker context available to the
  service user. Set `P0CODE_SANDBOX_ORG_ONLY=1` to require it for every snippet.
  If the context is missing, the request fails. This restriction covers the snippet
  runner only. Control other tools separately through your permission policy.
- For Boat, sign in with the Boat CLI as the service user, make the executable
  available on its PATH and set `P0CODE_SANDBOX_BOAT_ID` to the dedicated VM ID.
- Set `P0CODE_SANDBOX_PROVIDER` to `local`, `organization` or `boat` to choose
  the default. Organization-only mode takes precedence.

### Let an agent run code

A local **Full access** thread in **Default** mode can use `p0_code` to inspect
destinations with `p0.sandbox.options()` and run a snippet. For example,

```js
return await p0.sandbox.run({ provider: "local", language: "python", code: "print(6 * 7)" });
```

Omit the provider to follow the server default. Boat requires `allowPaid: true`
after explicit user approval. A Full access agent supplies this flag itself. Only
configure Boat for agents you trust to spend from the account.

Snippets are limited to 8,000 characters and a 20-second execution window.
The result includes the exit code, stdout, stderr and a flag for truncated output.
A missing runtime or a failed run never reroutes code to the host shell.

## Run a project in a remote sandbox

For a short-lived Linux VM controlled by an agent in your existing thread, see [Disposable cloud test VMs](./test-vms.md).

Use a remote Linux Docker engine to keep agents working after you close your laptop.
The sandbox runs its own p0code server. Your self-hosted relay carries its connection
to the phone or desktop. The relay needs no Docker permissions or project files.

This experimental launcher runs from a p0code checkout with Bash, Git and Docker CLI.
It installs the stable p0 CLI in a fresh Node 24 container. Each sandbox has a separate
home volume, a two-CPU limit, 4 GiB of memory and no published ports. It runs as a
non-root user with outbound network access. Use a trusted host and project. Host
administrators can access the volume and credentials, and a container shares its
host kernel.

To check whether Docker is running on a connected environment, open
**Settings → Environments → Sandboxing** and select **Check Docker**. This section also shows
[which agents are sandboxed](./permission-modes.md#check-which-agents-are-sandboxed) without a container.

## Choose where to run

- **Self-hosted or provider VM** — use an existing Docker context, or create one
  for a host where your SSH account already has Docker access.
  `docker context create workers --docker host=ssh://user@worker.example.com`
- **GitHub Codespaces** — replace `workers` below with `codespace:YOUR-NAME`.
  Use an existing Codespace with Bash, SSH and a Docker daemon, and sign in to
  GitHub CLI locally. This uses the selected GitHub account. Check the provider's
  idle timeout and billing. Stopping or rebuilding the Codespace can interrupt
  work or remove local volumes. Use an always-on VM for unattended work.
- **Local trial** — use the context printed by `docker context show`. If it runs
  on your laptop, shutting down that laptop stops the sandbox.

## Copy, link and monitor

1. Review the tracked files in your project's current commit. The launcher copies
   the entire repository root with `git archive HEAD`, including tracked secrets.
   It refuses dirty checkouts. Ignored local files, Git history, submodule contents,
   existing threads and provider logins aren't migrated. Git LFS pointers may need
   separate handling. This creates an independent copy with no automatic sync.
2. Run these commands from the p0code checkout. In the shell, install and sign in
   to the provider CLI you want to use. Put executables in `$HOME/.local/bin`.
   Exit the shell and restart the sandbox to refresh provider discovery.

   ```sh
   scripts/sandbox.sh workers create demo /path/to/project
   scripts/sandbox.sh workers shell demo
   # After you exit the sandbox shell
   scripts/sandbox.sh workers stop demo
   scripts/sandbox.sh workers start demo
   ```

   If `create` fails to start or initialize the new container, it prints any recent
   container logs and removes only the container created by that attempt without
   touching existing containers.

3. Get a fresh enrollment token from your [self-hosted relay](./remote-access.md#self-hosted-relay).
   Enter it at the hidden prompt. Check status until the relay is connected and
   the public certificate is ready. Generate a five-minute pairing code privately.

   ```sh
   scripts/sandbox.sh workers link demo https://relay.example.com
   scripts/sandbox.sh workers status demo
   scripts/sandbox.sh workers pair demo
   ```

4. On your phone or desktop, add an environment using the sandbox's `publicOrigin`
   from status and the pairing code. Open the copied project and start a thread
   there. Confirm you can follow the thread from the second device before turning
   off the original computer. Existing local turns stay on the original host.

## Monitor sandboxes

List sandboxes on a host, check container, server and relay readiness, or inspect
container logs without dropping to raw Docker commands:

```sh
scripts/sandbox.sh workers list
scripts/sandbox.sh workers status demo
scripts/sandbox.sh workers logs demo --tail 100
scripts/sandbox.sh workers logs demo --follow
```

`status` reports the container state, source commit, restart count or OOM/exit
code when stopped, whether the inner p0code server answers health checks, and the
relay status JSON (including `publicOrigin`).

## Get changes back and clean up

Pause edits first. Export includes everything in the project folder, including
new secrets and generated files. Save the archive privately and review it in a
fresh directory before applying changes.

```sh
umask 077
scripts/sandbox.sh workers export demo > demo.tar
scripts/sandbox.sh workers stop demo
```

Stopping preserves the home volume. Start again with `scripts/sandbox.sh workers start demo`.

To disconnect the relay without deleting the sandbox, run:

```sh
scripts/sandbox.sh workers unlink demo
```

Before permanently removing a sandbox and its anonymous home volume, export your
work and sign out of providers in `shell`. Removing the volume also deletes the
sandbox's threads and project copy. `remove` unlinks the relay if running, asks
for confirmation (or accepts `--yes`), and deletes the container and its anonymous
volume (`p0-sandbox-demo`). If a stopped sandbox is still linked to a relay, start
and `unlink` it before removing:

```sh
scripts/sandbox.sh workers remove demo
```

If unlinking fails while removing a running sandbox, `remove` reports the error and
preserves both the container and its anonymous home volume so you can inspect
`status` or `logs`, export work, or retry `unlink`. Only if you intentionally want
to delete the sandbox without unlinking first, pass `--skip-unlink` (which still
requires interactive confirmation or `--yes`):

```sh
scripts/sandbox.sh workers remove demo --skip-unlink
```
