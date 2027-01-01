# Tokscale

Use **Tokscale auto-publish** to preview usage on one machine and optionally publish it to
the public Tokscale leaderboard. You can preview without a Tokscale account.

1. Open **Settings → Plugins** and choose the machine whose usage you want to publish.
2. In **Shop**, search for **Tokscale auto-publish**, install it and review the permissions.
   In **Installed**, turn it on and choose **Configure**.
3. Choose **Preview usage**. The preview shows changed days in the last 30 days, tokens and
   estimated cost. Expand the data to inspect the JSON. Previewing sends nothing to Tokscale.
4. To publish, choose **Sign in to Tokscale** and **Approve in browser**. Enter the code at
   [tokscale.ai/device](https://tokscale.ai/device). If the panel still shows the code after
   approval, choose **Check sign-in**.
5. Choose **Publish now** for a single submission or pick **Daily** or **Hourly** and turn on
   **Publish automatically**. Each run recalculates usage, so it can include activity since
   the preview. The selected machine needs to stay online for scheduled publishing.

The submission includes a device identifier and daily totals broken down by client and model.
It excludes prompts, code, thread titles, project names and paths. **Sign out** stops scheduled
publishing on that machine. Previously published data stays on Tokscale.

## See account usage

With the plugin running and signed in, open **Usage → All environments** as an owner.
The daily **Tokens** and **Cost** charts include your public Tokscale profile. The status
line shows whether auto-publish is on and when the plugin last checked for changes.
Opening Usage reads your profile from tokscale.ai without sending credentials or publishing.

p0code counts each account once across machines. For each day, provider and model, it
keeps the higher token count and includes the corresponding additional cost. This is
an estimate because public totals have no session IDs. Separate activity in the same
group can overlap, and different time zones or model names can split a group.
Session counts, the past 24 hours and individual machine views use local scans.
If the profile is unavailable, you can still see those scans.

## If publishing is unavailable

- **No Configure button** — Make sure the plugin is running, you have owner access and you
  installed **Tokscale auto-publish**. The separate **Tokscale CLI** plugin runs
  `tokscale submit` on startup and hourly after you sign in with `tokscale login`.
  Turn off that plugin and any other CLI submissions before switching to avoid double counting.
- **No changes to publish** — The plugin already sent the same totals. If there is no
  supported usage, check the selected environment and the list of skipped models.
- **Preview or sign-in failed** — Check the machine’s connection, update the plugin in
  **Shop** and try again. The sign-in panel supports the public Tokscale service only.
