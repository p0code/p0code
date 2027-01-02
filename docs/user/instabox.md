# InstaBox

Use **Settings → Plugins → InstaBox** to give a local Full access thread in Default mode a temporary shell. Jobs can run in a container on your SSH server or in an [InstaBox](https://instabox.sh/) cloud sandbox. The plugin is off by default.

## Configure the server

Create `plugins/instabox/config.json` in your p0code server state directory (normally `~/.p0code/userdata`). Restrict the directory and file to the server user (0700 and 0600 on Unix). Omit either backend to disable it. Keep credentials out of chat and source control.

```json
{
  "ttlMinutes": 15,
  "maxCreatesPerDay": 4,
  "ssh": { "host": "job-server", "image": "node:24-alpine" },
  "hosted": { "apiKey": "REPLACE_WITH_INSTABOX_KEY", "allowPaidCreation": true }
}
```

**Your SSH server.** Configure an OpenSSH alias such as `job-server` for the account running p0code. Use a dedicated Linux host with rootless Docker and working resource limits. Verify its host key independently and confirm noninteractive access with `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes job-server docker version`. Preload the selected image on that host with `docker pull node:24-alpine`. You can also use `python:3.13-alpine` or `alpine:3.22`. The box runs as an unprivileged user with no network, a read-only root and a writable temporary directory. Docker access itself is powerful. Use a trusted, isolated host.

**Hosted InstaBox.** Review [pricing](https://instabox.sh/pricing) first. Use a dedicated account or workspace and an API key scoped to sandbox creation, lookup, command execution and deletion. The plugin uses the [InstaBox API](https://api.instabox.sh/v1/openapi.json) and the default sandbox template. Enabling paid creation lets an agent acknowledge charges on your behalf. Agents are instructed to get approval before doing so. There is no separate confirmation dialog. Time and creation limits are not spending caps. Full access processes running under the same OS account can read the configuration file.

After setup, enable the plugin. Expand **InstaBox** to change **Use hosted InstaBox by default**. With both configured, SSH is the initial default. A thread can select either provider for an individual job. With only one configured, the switch is fixed. An error never sends the job to the other backend.

## Run a job

Ask your agent to “Use InstaBox over SSH to run a Node smoke test, return the output and delete the box.” No project files or credentials are copied automatically. The agent can inspect the interface with `p0.help("instabox")` in `p0_code`. Use separate calls in the same thread.

```js
return await p0.instabox.create({ provider: "ssh" });
```

For a hosted job, specify `provider: "hosted"` and `acceptCharges: true` after approving costs. Wait for `p0.instabox.status()` to report `running`. Each command runs in a fresh shell. Files in the box persist between calls.

```js
const { id } = await p0.instabox.status();
return await p0.instabox.exec({ id, command: "node -p '6 * 7'" });
```

Save results before cleanup, including on failure. After deletion, check status until it reports `absent`.

```js
const { id } = await p0.instabox.status();
return await p0.instabox.destroy({ id });
```

## Limits and recovery

Each server permits one box at a time across both backends. Set a lifetime of 5–120 minutes and a limit of 1–24 creation attempts per UTC day. Allow up to 20 seconds per command. Long output is truncated. Background processes can survive a command timeout until the box is deleted.

After a timeout, check status before retrying. A lost create response reserves the slot until recovery or expiry. The plugin records the reservation before contacting the provider and looks for the same box after restart. Docker removes the container when its timer exits. The plugin requests scheduled deletion from InstaBox and checks for expired boxes while running. Confirm deletion with the provider before disabling the plugin, changing hosts or rotating credentials, particularly if cleanup reports an error. Look for the name `p0-` followed by the box ID.
