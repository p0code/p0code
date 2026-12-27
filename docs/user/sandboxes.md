# Run a project in a remote sandbox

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
