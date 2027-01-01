# Install p0code

p0code runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch p0code and configure providers afterwards.

## Command line

Install the `p0` command to `~/.local/bin` (Apple silicon macOS and x64/arm64 Linux):

```bash
curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/scripts/install.sh | sh
```

If that folder is not on your `PATH` yet, the installer says so and, for zsh,
bash on Linux, and fish, prints a command to add it. If a `p0` that the
installer or the desktop app did not create is already there, it leaves that
one alone and stops. Set `T3CODE_CHANNEL=nightly` to install the nightly train, or
`T3CODE_VERSION` to pin an exact version.

| Task                                  | Command                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- |
| Start the server and open the web app | `p0`                                                                    |
| Start the server without a browser    | `p0 serve`                                                              |
| Use it from your other devices        | `p0 up` ([details](./remote-access.md))                                 |
| Keep it running in the background     | `p0 service install` ([details](./background-service.md))               |
| Move to the newest release            | `p0 update`                                                             |
| Reclaim database space                | `p0 doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                       | `p0 uninstall`                                                          |

Run `p0 help` or `p0 --help` for the full reference. To start in a new working
directory, use an explicit path such as `p0 ./my-project`. A bare directory name
is accepted only if it already exists.

If `p0` or `p0 start` reports an already running server, run the `p0 pair`
command it names and open the pairing URL to connect to that server. Stop it
before starting a replacement, or use a different `--base-dir` for an
independent server.

p0code is not published to npm. The `p0` package there is unrelated, so do not
run `npx p0`.

### Intel Macs

There is no `p0` executable for Intel Macs (the desktop app is available). To
run a server there, build it from source with `vp`, which provides the Node version it needs
([Install vp](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/pingdotgg/t3code
cd t3code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

`p0 update` and the background service do not apply to a server run this way;
update it with `git pull` and a rebuild.

## Desktop app

Choose the [latest stable release](https://github.com/p0code/p0code/releases/latest)
or the newest [Nightly prerelease](https://github.com/p0code/p0code/releases?q=nightly).
Expand **Assets** on the release you want.

### Windows

Check **Settings → System → About → System type** and download the matching installer.

| Processor        | Desktop installer            |
| ---------------- | ---------------------------- |
| Intel or AMD x64 | `p0code-<version>-x64.exe`   |
| ARM64            | `p0code-<version>-arm64.exe` |

Run the `.exe` to install p0code. The `.exe.blockmap` file is for automatic
updates. The `p0-<version>-win32-*.zip` archives contain the standalone CLI.
WSL is optional. To run agents inside a Linux distro, see
[Windows Subsystem for Linux](#windows-subsystem-for-linux).

### Other platforms

| Platform           | Install                                                      |
| ------------------ | ------------------------------------------------------------ |
| macOS              | `brew install --cask p0-code`                                |
| Debian, Ubuntu     | `sudo apt install ./T3-Code-*.deb`                           |
| Arch Linux         | `yay -S t3code-bin`                                          |
| Arch Linux nightly | `yay -S t3code-nightly-bin`                                  |
| Nix                | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code` |

### Linux

The DEB and RPM packages install the tools for [Agent Desktops](./outside-agents.md#view-and-control-agent-desktops).
The Linux shell installers offer them during setup. For unattended installs, set
`P0CODE_LINUX_DESKTOP=1` with package manager privileges or `0` to skip.
AppImage users and existing CLI installations can install these tools separately.
The virtual display starts only when you open Desktops.

AppImage and `.deb` downloads are available for x86_64 and ARM64. Check your
architecture with `uname -m`: for `x86_64`, choose a file ending in
`x86_64.AppImage` or `amd64.deb`; for `aarch64`, choose `arm64.AppImage` or
`arm64.deb`.

To launch an AppImage, open a terminal in its download folder. Replace
`T3-Code.AppImage` below with the exact filename you downloaded:

```bash
chmod +x ./T3-Code.AppImage
./T3-Code.AppImage
```

The `.deb` updates itself like the other desktop builds. It asks for your
password to install each update. If your desktop has no password prompt, the
update fails. Download the new `.deb` and install it the same way.

The AUR packages support x86_64 and ARM64.
Update AUR installs with your AUR helper, such as `yay -Syu`, instead of the
in-app updater.

### Nix (nixpkgs)

p0code is maintained in [nixpkgs](https://github.com/NixOS/nixpkgs/tree/nixos-unstable/pkgs/by-name/p0/t3code).
The command above installs from `nixos-unstable` and requires Nix 2.30 or later with
`nix-command` and `flakes` enabled. Launch the desktop app with `t3code-desktop`;
the package also includes the `p0` command.

On NixOS, you can instead add the package to your system configuration, using
a nixpkgs revision that includes `t3code`:

```nix
environment.systemPackages = [ pkgs.t3code ];
```

Apply the change with `sudo nixos-rebuild switch`. For Home Manager, add
`pkgs.t3code` to `home.packages` and run `home-manager switch`.

Update a profile installation with `nix profile upgrade t3code`. For NixOS or
Home Manager, update your configuration's nixpkgs input or channel and rebuild.
Nix manages both the desktop app and the bundled
`p0` command; use Nix to update them instead of the in-app updater or `p0 update`.

### The `p0` command

The desktop app includes the `p0` command-line tool. A new install sets it up
on first launch; after an update, or any time, choose **Install** next to
**p0 command** in **Settings → About**. On macOS and Linux it adds a `p0` link
in `~/.local/bin` (or `~/bin`); on Windows it adds the app's command folder to
your `PATH`. Open a new terminal afterwards. If the folder is not on your
`PATH`, **Add to PATH** on the Welcome page or in **Settings → About** adds one
line to your shell's startup file. **Remove** takes it off, and the app does not
add it again. If you already have another `p0`, it stays as it is.

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → Sharing & access** to run agents and projects
there. Install the provider CLIs inside that distro. p0code installs its own
server runtime there automatically; the first launch after an app update can
take longer.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
p0 app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `p0 app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `p0 app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

For the p0code Android app based on the T3 Code mobile client, download the `p0code-<version>.apk` asset from [GitHub Releases](https://github.com/p0code/p0code/releases) on a release that includes it. Scan a pairing QR or paste a link from Sharing & access. Use a trusted HTTPS host or self-hosted relay. [Android setup and supported features](../../apps/mobile/README.md).

The p0code APK supports 64-bit ARM (arm64-v8a) and x86_64. It cannot run on 32-bit Android. If both apps are installed, Android may ask which app should handle a T3 pairing link.

The upstream T3 Code app is distributed separately through the
[App Store](https://apps.apple.com/us/app/p0-code-remote-claude-more/id6787819824) or
[Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code).
The phone connects to a server on another machine. Follow
[remote access](./remote-access.md) to connect using a pairing URL over a direct connection or self-hosted relay.

- Store builds work with both Stable and Nightly servers. Upstream Android beta APKs are under [Android beta releases](https://github.com/pingdotgg/t3code/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider            | Install and authenticate                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex               | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. |
| Claude              | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`.                                                              |
| Cursor              | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                     |
| Grok Build          | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                        |
| Kiro                | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`.                                                                                |
| OpenCode            | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                  |
| Antigravity         | Install and sign in with Google from p0code's provider settings.                                                                                          |
| Pi                  | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                        |
| Muse Code           | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in Settings → Providers.                          |
| fx                  | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`.                                                        |
| GitHub Copilot      | Install the [Copilot CLI](./providers-copilot.md) and enable GitHub Copilot in **Settings → Providers**.                                                  |
| ACP Registry agents | Add [ACP agents](./providers-acp.md#add-an-agent) from **Settings → Providers → Add provider → Show more**.                                               |

Provider CLIs must be on the server's `PATH`. If p0code cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

p0code warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

When a provider CLI is behind its latest release, its provider card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, mise, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or
the CLI's own update command when p0code cannot tell. Claude, Codex, and
OpenCode installs p0code cannot identify stay manual: update them through the
installer you used. p0code runs `mise upgrade`
only for a tool your mise config requests as `latest` when the provider's binary
path is a mise shim or under the tool's `installs/<tool>/latest` link; update a
pinned version, or a path into one version's directory, through mise yourself.
Update a CLI installed with Nix through Nix.
Cursor and Antigravity update with p0code. Homebrew and Chocolatey installs
compare against the version their package manager offers, which can trail the
npm release; update Claude installed with Chocolatey through Chocolatey.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release p0code tested. When p0code finds a newer compatible
release, their setup in **Settings → Providers** offers an update.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, p0code does not display
their original values.

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Kiro](./providers-kiro.md),
[Pi](./providers-pi.md), [Muse Code](./providers-muse.md), [fx](./providers-fx.md), and
[ACP Registry agents](./providers-acp.md).

### Provider check timeouts

If a provider works in its CLI but p0code reports a timeout while checking it,
allow more time in the T3 server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 p0 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how p0code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a host available.
- [Updating p0code](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure p0code for everyone on a machine.
