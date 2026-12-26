# Update a Docker Compose relay from p0code

A relay running from the official Compose file can take updates from **Review updates** in the web
and desktop apps. This is off until you turn it on, once, on the relay host.

## Before you start

You need:

- Linux with systemd, and root access. Relays on macOS, Windows or rootless Docker
  [update on their host](#update-on-the-host).
- The official `docker-compose.yaml` without edits or override files. Settings in `.env` are fine.
- An official release instead of `latest`. Choose one from the
  [releases](https://github.com/p0code/p0code/releases) that is not older than the relay you run.

## Turn it on

In the relay directory (`~/p0code-relay` if you used the installer), replace `v1.2.3` with the
release:

1. Keep a copy of the Compose file you have, then download that release's files.

   ```sh
   cp docker-compose.yaml docker-compose.yaml.bak
   curl -fsSLO https://raw.githubusercontent.com/p0code/p0code/v1.2.3/docs/relay/docker-compose.yaml
   curl -fsSLO https://raw.githubusercontent.com/p0code/p0code/v1.2.3/docs/relay/compose-updater.sh
   ```

2. Set `RELAY_VERSION=v1.2.3` in `.env`. Remove `RELAY_IMAGE` if it is there.
3. Start that release, then turn on updates. Linked machines disconnect briefly each time the relay
   restarts.

   ```sh
   docker compose pull relay && docker compose up -d --no-build
   sudo bash compose-updater.sh enable
   ```

If something does not match, `enable` says what and leaves the relay as it was.

## Update the relay

Follow [Update your relay](./updating.md#update-your-relay). Accounts with update permission
can generate a code in the portal. Operators can also get one from the relay directory on the host.

```sh
docker compose exec relay p0relay admin
```

The relay moves to the release's own image, `ghcr.io/p0code/p0code-relay:v<version>`. The update
counts only once that relay is healthy and reports the new version. Accounts, linked machines,
certificates and settings stay, and `RELAY_VERSION` in `.env` follows the update.

If the new release does not start, the relay goes back to the one it had. That restores the program,
not the data: the relay's data volume stays as the new release left it. For a copy you can go back
to, back up the `p0code-relay_relay-data` volume before updating.

The Compose file itself is not updated. When a release needs a new one, repeat
[Turn it on](#turn-it-on) with that release.

## What the relay can do

The relay never gets access to Docker or the host. It can only leave a note naming a release. A
root-owned helper on the host reads the note, and refuses anything except an official release newer
than the installed one. It stops working if you edit the Compose file, until you turn it on again.

## Turn it off

In the relay directory:

```sh
sudo bash compose-updater.sh disable
```

This restarts the relay on the release it already runs.

## Update on the host

This always works, with or without updates from p0code. Set the new `RELAY_VERSION` in `.env`, or
leave it unset for `latest`, then run in the relay directory:

```sh
docker compose pull relay && docker compose up -d --no-build
```

## If an update fails

**Review updates** shows the reason. For details, run on the relay host:

```sh
journalctl -u p0code-relay-compose-update
```

If p0code says the relay must be updated on its host, turn updates on again with the steps above.
