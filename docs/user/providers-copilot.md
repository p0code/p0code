# GitHub Copilot

The built-in GitHub Copilot provider uses the Copilot SDK to start the Copilot CLI on the machine that hosts the thread. It starts disabled. Existing ACP Registry instances and their threads keep working. To switch, start a new thread with **GitHub Copilot**.

## Connect

1. Install the [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) on the host.
2. Open **Settings → Providers**, select the host, and enable **GitHub Copilot**. If the host cannot find `copilot`, set **Binary path**.
3. Choose **Sign in** and approve the browser or device-code request. GitHub Enterprise Cloud accounts can enter their organization's `ghe.com` address. Copilot can also use an existing GitHub CLI (`gh`) login.

On a host without a system keychain, Copilot may ask to store the login **without encryption** in `~/.copilot/config.json` or under `COPILOT_HOME`. Anyone able to read that file can use the login. Decline to leave it unsaved. To remove a login stored this way, edit that file on the host.

Signing out affects every provider and terminal on that host sharing the same login and stops their running threads. Copilot may switch to another saved account. When it borrows a GitHub CLI login, sign-out is unavailable in p0code. Change accounts to give Copilot its own login.

For an instance with its own token, set **GitHub token** in the provider settings. The token takes precedence over saved logins. p0code strips GitHub tokens inherited from its server process before it applies the instance's environment.

## Models and usage

The picker shows the models available to your account, including **Fusion** or **Auto** where supported. An organization can restrict the model list. Copilot also reads custom models from its `providers.json` or `COPILOT_PROVIDER_*` environment variables. These can work without signing in to GitHub. Refresh the provider after changing the file.

Choose a custom agent from your Copilot configuration or the project's `.github/agents`. The selected thread model takes precedence. Larger context windows that cost more require an explicit selection.

**Limits** shows allowances reported by Copilot. Allow usage access to include local history from `session-state` in the Copilot home folder, including CLI sessions and subagents. Shared calls in forks count once. Estimated API costs can differ from plan charges. Generating thread titles, commit messages or PR descriptions through Copilot can consume quota.

## Permissions and threads

- **Supervised** asks before edits and commands, except workspace reads and commands Copilot considers read-only.
- **Auto-accept edits** also permits edits in the thread's folders.
- **Auto** uses Copilot's assisted approval.
- **Full access** skips ordinary approval requests. Organization policies, sandbox limits and human-only approvals still apply.

Project hooks, language servers and MCP servers in project agents require a trusted folder or Full access. Copilot uses its own CLI settings, including URL rules, disabled skills and sandbox options. If an organization policy conflicts with the requested sandbox settings, p0code stops the launch or resume and shows the error. It can load MCP servers from its configuration alongside p0code tools.

Follow-ups can steer the active turn. Background commands keep reporting output and a finished background agent can start a continuation. Use **Stop** to stop the work. Fork, rewind and `/compact` are available. Close the matching Copilot CLI session before continuing a thread in p0code.
