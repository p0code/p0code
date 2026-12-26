# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

Clone with `--recurse-submodules=plugins` so bundled plugins under `plugins/` are checked out
(the vendored `.repos/` references are not build inputs and stay uninitialized):

```sh
git clone --recurse-submodules=plugins https://github.com/p0code/p0code.git
```

On Windows, also enable long paths so `.repos/` checks out cleanly:

```powershell
git clone --recurse-submodules=plugins -c core.longpaths=true https://github.com/p0code/p0code.git
```

From the repository root:

```sh
pnpm install
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

GitHub ([p0code/p0code](https://github.com/p0code/p0code)) is canonical. An optional self-hosted or third-party forge can mirror this fork for parallel agent work, but it must mirror this fork—never upstream T3 Code. Point `origin` at the mirror and keep a `github` remote on p0code/p0code:

```sh
git remote set-url origin <mirror-url-for-this-fork>
git remote add github https://github.com/p0code/p0code.git
```

With `origin` on a mirror, use that forge's CLI instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. Leave T3 Connect settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/t3code-dev`, `--browser`).
- **State and ports:** Linked worktrees default to `<worktree>/.t3/userdata` (outranking `P0CODE_HOME` and `T3CODE_HOME`) and seed on first start from a read-only snapshot of `~/.p0code/userdata/statev2.sqlite` when it is at most 500 MiB (`--no-seed` or `T3CODE_DEV_SEED=0` skips; `vp run migrate-dev-db` refreshes manually). Plain clones and the main checkout default to `~/.p0code/dev`. Never point a dev server at `~/.p0code/userdata` or a stock T3 Code `~/.t3/userdata`. Read actual ports from `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Desktop backend:** The dev desktop runs `p0d`, rebuilt into `apps/p0d/dist/<goos>-<goarch>/` with `go build` whenever its sources are newer. Without Go it uses an older build or `~/.p0code/bin/p0d`, else shows where it looked. p0d's Node sidecar needs a data folder named `userdata`, so the main checkout's `~/.p0code/dev` can't run it: use a worktree or `--home-dir`, or choose **Use legacy Node backend this once**. p0d's own output goes to `<userdata>/logs/p0d.log`.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, affected typechecks, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp lint <files>`, `vp run --filter <pkg> typecheck`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- Typechecking uses `effect-tsgo tsrs --noEmit` (`@effect/tsgo`), not `typescript`. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the same-arch Linux CLI archive via `--wsl-runtime`, which `scripts/build-desktop-artifact.ts` embeds as `resources/wsl-runtime.tar.gz` (the release workflow builds no Windows target). For signing and macOS passkeys, see [release](./03_release.md) and [Relay setup](./02_relay-setup.md#desktop-passkeys).

## Native GPUI client (`native/`)

The Rust workspace under `native/` (`p0-protocol`, `p0-i18n`, `p0-client`, `apps/p0-gpui`) pins its toolchain in `native/rust-toolchain.toml` (`1.100.0`, required by `gpui-pre 0.3.14`) and caps Cargo concurrency in `native/.cargo/config.toml` (`jobs = 3`, `clang` + `mold` on Linux) to keep peak RAM under ~6.5 GiB.

macOS needs only Xcode command line tools and `rustup`; a first build takes about 15 minutes. In a checkout or worktree made without `--recurse-submodules=plugins`, run `git submodule update --init plugins/t3-connect-bridge plugins/obsidian-shared-memory plugins/backup` before `pnpm install --frozen-lockfile`, or the install fails with `ERR_PNPM_OUTDATED_LOCKFILE`.

### Linux GPUI build prerequisites

```sh
# Debian 13 / Ubuntu 24.04
sudo apt-get install build-essential clang mold pkg-config cmake \
  libfontconfig1-dev libfreetype6-dev \
  libwayland-dev libxkbcommon-dev libxkbcommon-x11-dev \
  libx11-xcb-dev libxcb-render0-dev libxcb-shape0-dev libxcb-xfixes0-dev \
  libxcursor-dev libxi-dev libasound2-dev libvulkan1 mesa-vulkan-drivers
```

The native Settings search reads `native/apps/p0-gpui/src/settings/search_index.rs`, generated from `apps/web/src/components/settings/settingsSearch.ts`; after adding or renaming a setting in that list run `vp run native-settings-search:generate` (`native-settings-search:check` fails when it is stale).

Design tokens in `native/crates/p0-theme/src/generated.rs` are generated from the web app's theme sources; after changing `apps/web/src/index.css`, the built-in theme palettes or project icon colors, or upgrading `@pierre/diffs` (code block syntax colors), run `vp run native-theme:generate` (CI runs `native-theme:check`).

Run tests and clippy from `native/`:

```sh
cd native
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

### macOS app bundle

```sh
vp run --filter p0 build              # the Node server p0d runs
native/scripts/bundle-macos.sh        # release/p0Code (GPUI).app
open "release/p0Code (GPUI).app"
```

The script (`--help` lists its options) builds `p0-gpui` and, with Go installed, a `p0d` that it
puts in `Contents/Resources`, where the app looks first. The bundle is for the machine that built
it, not for distribution:

- It records this checkout's `node` and `apps/server/dist/bin.mjs` in `Info.plist`, because a
  Finder launch can find neither. Keep the checkout where it is and rebuild after moving it. It
  opens its own data in `~/.p0code-gpui/userdata` (see below) with that checkout's server; to try
  it on other data, run `open "release/p0Code (GPUI).app" --args --home /tmp/gpui-home/userdata`.
- People who reach it over a self-hosted relay load their pages from that server (a guest's chat,
  an agent's sign-in), which needs the web build `vp run --filter p0 build` makes. The script warns
  when there is none.
- It is signed ad hoc, so macOS ties Screen Recording and Accessibility grants to that exact build
  and asks again after a rebuild (remove the stale entry in System Settings first). Pass
  `--sign <identity>` with a certificate from your keychain to keep them across rebuilds.
- Its bundle identifier is `dev.p0code.gpui`, so it installs beside the Electron app.

A `p0d` the app spawns exits when the app dies (`--exit-with-parent`), and an app that attaches to a `p0d` that is a different build, serves another data folder or runs a different explicitly named Node server script shows a dismissible banner saying so; quit that `p0d` or pass `--home`, `--p0d-bin` and `--legacy-server` to match it. It only warns: the Electron app stops and replaces a `p0d` that reports a version older than itself, but this client starts its own with `--exit-with-parent`, so one it finds is a deliberate or crashed leftover, and replacing a `p0d` someone else runs would end their runs.

`p0-gpui` has a home of its own and never shares the main app's. It resolves `--home <dir>/userdata`, then `$P0CODE_GPUI_HOME` (the folder that holds `userdata`), then `~/.p0code-gpui/userdata`. That home has its own database, `p0d`, ready file, desktop secret, sidecar state, logs, worktrees and preferences. A `$P0CODE_HOME` inherited from a terminal the main app started is ignored, and `p0d`, its Node sidecar and the terminals and agents they run get `P0CODE_HOME`/`T3CODE_HOME` set to this home, so nothing they start writes to `~/.p0code`. `--home` pointing into `~/.p0code`, `~/.t3`, `$P0CODE_HOME` or `$T3CODE_HOME` is refused. Nothing is imported from the main app. Finding `p0d` is read-only: next to the app, `--p0d-bin`, `~/.p0code-gpui/bin`, `apps/p0d/dist` of the checkout the app was built in, `PATH`, and only then the main app's `~/.p0code/bin`. A debug build also looks in the checkout it is started from, for `p0d` and for the Node server; a release build does not, because the working directory can be anyone's repository, so one built outside its checkout (`CARGO_TARGET_DIR`) needs `--p0d-bin` and `--legacy-server`.

A new home starts empty, so the first window is a Welcome page that lists the agents on the machine and offers the projects and threads in the Claude Code, Codex and Pi histories. The separate home does not hide the CLIs' sign-ins: the server finds `claude` and `codex` through the login shell's `PATH` and reads their credentials from `~/.claude`, `~/.codex` and the macOS Keychain, none of which depend on `P0CODE_HOME`. What a new home does not have is the main app's own settings: provider instances, favorite models, keybindings and projects.

Every desktop sign-in revokes the previous desktop session, so two copies of the app on one home would sign each other out. The app therefore holds an OS file lock (`p0-gpui.lock` in the home) while it runs, `--smoke` included; a second launch on the same home exits with a message naming the first. The OS releases the lock when the holder dies, so a crash or `kill -9` leaves nothing to clean up. If a signed-in session is revoked anyway, `p0-gpui` signs back in a few times with growing delays, then waits for **Sign in here**.

`p0d` serves most RPCs through its Node sidecar, which needs a home named `userdata` and a server
to run. Without a built `apps/server/dist/bin.mjs`, pass the sources. Headless smoke test (never
point at `~/.p0code/userdata`; the app refuses it):

```sh
cd apps/p0d && go build -o /tmp/p0d-dev ./ && cd ../..
native/target/debug/p0-gpui --smoke --home /tmp/p0-gpui-smoke/userdata --p0d-bin /tmp/p0d-dev \
  --legacy-server "\"node\" \"$PWD/apps/server/src/bin.ts\" \"--mode\" \"web\" \"--no-browser\""
```

Add `"--dev-url" "http://127.0.0.1:59999"` to the sidecar command to get the free Replay (dev)
provider. Without a desktop session, `Xvfb :93` plus lavapipe (`mesa-vulkan-drivers`) renders the
window; `xwd -root` captures it.
