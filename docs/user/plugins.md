# Plugins

In **Settings → Plugins**, use **Manage plugins on** to choose a machine in your current profile.
Installing, configuring or turning on a plugin affects all projects on that machine. You need
owner access there. Changing machines leaves the previous machine’s plugins alone.

To run plugins on a remote server, first [add it as a p0code environment](./remote-access.md).
A p0server deployment account alone does not run p0code plugins.

Find bundled add-ons in **Shop**. Once you use one, it also appears in **Installed**, even
after you turn it off.

Plugins run inside the server with your user's rights. The capabilities you approve tell you what a
plugin says it does; they are not a sandbox. Only install plugins you trust.

To publish an environment at your own HTTPS hostname, see [Cloudflare Tunnel](./cloudflare-tunnel.md).

## Find and inspect installed plugins

Search by name, ID, version, source type, permission or external service. Use **Needs review**
to find pending approvals or **Updates** to see confirmed catalog updates. GitHub and local
plugins can be updated manually. **Refresh plugins** checks the catalog again.

Select a plugin’s name to see its permissions, external services and version history.
The switch controls the current version. A staged version still needs your approval.

## Add a plugin

Choose **Add plugin**, then one of:

- **GitHub URL**: `owner/repo`, `owner/repo@tag`, a repository URL, or a release URL. A release
  with a prebuilt plugin is downloaded; a repository without one is built from source.
- **Local folder or file**: a plugin folder, or a `.zip` or `.tgz` archive.

You can also drag a plugin folder or archive onto the **Installed plugins** section.

A prebuilt plugin is a `manifest.json` and a `plugin.mjs`. A folder with a `package.json`, a
`manifest.json` and no `plugin.mjs` is plugin source, and the server builds it.

Folders are read by the server, so dropping or choosing one works in the desktop app when the
environment runs on the same computer. For any other environment, drop or upload a `.zip` or
`.tgz` (up to 32 MiB); the file is sent to the server. A folder uploaded from another computer
only sends its `manifest.json` and `plugin.mjs`, so it cannot be built from source.

## Building from source

Building from source runs on the server and can take a few minutes. The server needs:

- macOS or Linux (not Windows).
- `git`, `node`, and `pnpm` on its `PATH`.
- Room for a p0code checkout. The first build downloads one into the server's state folder,
  several hundred MB; later builds update it.

Private repositories use the server's own git credentials; git never prompts for a password, so
a repository the server cannot reach fails instead of waiting. Dependency install scripts never
run. The source must include a `manifest.json`: the server never runs plugin code to find out what
it is before you approve it.
If a build fails, the error says so and the server log has the tool output.

On web and desktop, turn on a plugin and select **Configure** to change the settings it offers.
Plugins built from source can use the same switches. Custom panels are limited to bundled plugins.

## Review and turn on

A new plugin does not run in the server until you approve it. After it is added, p0code shows the
capabilities it asks for and where that version came from. Choose **Confirm and activate**, then turn the plugin on with its switch. Choose
**Keep staged** to decide later; the plugin shows **Review and activate** until you do.

## Update, roll back, or remove

Use **Review updates** in the sidebar to update installed shop plugins together
with the app or on their own. Select each plugin on the machines you want, then
click **Update**. A disabled plugin stays off. Bundled plugins update with
p0code. Use **Settings → Plugins** for GitHub and local sources.

If an enabled plugin fails to start during a one-click update, p0code tries to
restart the previous version and reports the result. It skips the failed
release on future checks. Restoring the code does not undo changes to plugin data.

When you approve activation in **Review updates**, the server can switch to
the selected release if the plugin declares the same access. If its capabilities,
external services, HTTP routes, sign-in support or unofficial status change,
the current version stays active. Review the downloaded version in
**Settings → Plugins → Installed → Needs review**. Older servers may require
this step for every release.

Using **Update** on an individual plugin in Settings still downloads the new
version for separate approval.

Select the plugin’s name to expand these actions.

- **Roll back** returns to the previous version shown on the button.
- **Remove** deletes the plugin's code. Its data and secrets stay unless you tick **Also
  permanently delete plugin data and secrets**.

## From agents

An agent in a **Full access** thread can add a plugin with `p0.plugins.install`, giving an absolute
folder or archive path on the server, or `owner/repo[@tag]`. The call returns at once and the
install continues in the background; `p0.plugins.list` shows its progress until the server
restarts. You still review and approve the plugin in Settings → Plugins before any of it runs.

## Run an action

Run `p0 plugin invoke PLUGIN_ID ACTION` on the server machine. The plugin must already be enabled. Check the plugin's documentation for its action names, input and effects. With no input, the command sends an empty object. It prints the JSON response to standard output.

```sh
p0 plugin invoke multi-region status
p0 plugin invoke multi-region inspect
```

Pipe a JSON object into the command for actions that need arguments. Keep private values out of shell history, command arguments, tracked files and agent transcripts. For example, redirect a private file into an action using `p0 plugin invoke PLUGIN_ID configure < /path/to/private-config.json`.
