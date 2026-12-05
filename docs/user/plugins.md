# Plugins

Plugins add features to an environment's server. Manage them in **Settings → Plugins**, under
**Installed**. Each environment has its own plugins, and managing them needs owner access on that
environment.

Plugins run inside the server with your user's rights. The capabilities you approve tell you what a
plugin says it does; they are not a sandbox. Only install plugins you trust.

## Add a plugin

Choose **Add plugin**, then one of:

- **GitHub URL**: `owner/repo`, `owner/repo@tag`, a repository URL, or a release URL. A release
  with a prebuilt plugin is downloaded; a repository without one is built from source.
- **Local folder or file**: a plugin folder, or a `.zip` or `.tgz` archive.

You can also drag a plugin folder or archive onto the **Installed plugins** section.

A prebuilt plugin is a `manifest.json` and a `plugin.mjs`. A folder with a `package.json` and no
`plugin.mjs` is plugin source, and the server builds it.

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

Private repositories use the server's own git credentials. Dependency install scripts never run.
If the source has no `manifest.json`, the server reads the manifest from the built plugin in a
separate Node process that can only read the build folder.
If a build fails, the error says so and the server log has the tool output.

A plugin built from source does not load its own settings panel in Settings → Plugins.

## Review and turn on

A new plugin does not run in the server until you approve it. After it is added, p0code shows the
capabilities it asks for. Choose **Confirm and activate**, then turn the plugin on with its switch. Choose
**Keep staged** to decide later; the plugin shows **Review and activate** until you do.

## Update, roll back, or remove

- **Update** gets a newer version from where the plugin came from. A new version waits for your
  approval like a new plugin, and the active version keeps running until then.
- **Roll back** returns to the previous version.
- **Remove** deletes the plugin's code. Its data and secrets stay unless you tick **Also
  permanently delete plugin data and secrets**.

## From agents

An agent in a **Full access** thread can add a plugin with `p0.plugins.install`, giving an absolute
folder or archive path on the server, or `owner/repo[@tag]`. The call returns at once and the
install continues in the background; `p0.plugins.list` shows its progress until the server
restarts. You still review and approve the plugin in Settings → Plugins before any of it runs.
