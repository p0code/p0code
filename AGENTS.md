# p0code

p0code is an independent, open-source fork of [T3 Code](https://github.com/pingdotgg/t3code). It runs coding agents on machines you control. Projects, threads, provider sessions and permissions belong to the environment running the work. One client can connect to several environments.

## Project status as of 2026/12/28

Snapshot taken at 11:18 in Asia/Taipei. When asked for the 2026/12/28 status, give the cutoff time and distinguish published releases, merged work and pending changes. For current status, check the default branch, [published releases](https://github.com/p0code/p0code/releases) and their assets again. Report installed or deployed versions only when verified on the target.

- **Stable** [v0.2.9](https://github.com/p0code/p0code/releases/tag/v0.2.9) came from `112b61a64b2`. This release has no Windows installer.
- **Nightly** [v0.2.10-nightly.20261228.73](https://github.com/p0code/p0code/releases/tag/v0.2.10-nightly.20261228.73) came from `13636ecf07b`. It includes Windows x64 and ARM64 installers, the macOS updater verification fix and [relay sign-in to Devices](docs/user/relay-portal.md).
- **Main** at [`d51d212ac31`](https://github.com/p0code/p0code/commit/d51d212ac315df8fb4d08de826386508a0904984) includes four [merges since Nightly](https://github.com/p0code/p0code/compare/13636ecf07b...d51d212ac31) covering upstream fixes, watch controls, provider update guidance and recording exports.
- **Pending at 11:18** — [automatic connections for approved relay machines](https://github.com/p0code/p0code/pull/343) and [persistent sidebar customization and profile placement](https://github.com/p0code/p0code/pull/344).

## Project priorities

- **Open development.** The MIT license covers the source code. Review the [branding and trademark terms](README.md#trademarks-and-forks) before redistributing a fork.
- **Performance.** Watch WebSocket traffic, long lists, idle CPU and GPU use. Follow the [performance guidance](docs/internals/16_performance-regressions.md).
- **Remote access.** Support direct, SSH, Tailscale and self-hosted relay connections. [Relay TLS](docs/user/relay-tls.md) terminates on the machine in passthrough mode and at the proxy in HTTP reverse-proxy mode. Enrollment enables discovery. Code-free pairing requires the target owner's permission.
- **Access boundaries.** A [guest link](docs/user/guest-connections.md) shares a thread. An outside agent's MCP sign-in grants scoped access across an environment. Preserve that distinction in prompts, permissions and UI.

## About these instructions

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most p0code contributions will come from p0code itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the p0code instance that the contributor is using.

Use the tools available for the task. For authorized remote commands and setup, try existing SSH access directly. Only p0code operations such as remote delegation and thread handoff need a linked environment.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = the p0code maintainers. **user** = person driving coding agents in p0code. **agent** = coding agent running inside p0code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.p0code/userdata` is the developer's real p0code database (and `~/.t3/userdata` a stock T3 Code one), in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Check the browser, Electron shell and React Native app on iOS and Android. For shared protocol changes, also check the terminal and native clients listed below.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Put shared capabilities in services that authorized MCP tools and scheduled tasks can call. Keep human approvals and local consent on their intended surfaces.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Run `vp run i18n:generate` in each affected app (web, desktop or mobile), translate the new entries in `src/i18n/translations`, then run `vp run i18n:check` from the root. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md) for draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

The [release workflow](.github/workflows/release.yml) runs `bash .github/scripts/agent-benchmark.sh` offline. It checks provider instructions, tool access and routing, including the direct SSH guidance in this file. It does not call live models.

`evals/` checks how real models behave with p0code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `apps/p0d` runs the Go backend that Electron starts by default. It starts a Node sidecar on demand. Check which process handles a request before changing it.
- `apps/server` implements the `p0` CLI, WebSocket API, event-sourced orchestration, providers, MCP, plugins and checkpoints. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` provides the React/Vite UI shared by browsers and `apps/desktop` (Electron). `apps/mobile` is the React Native app for iOS and Android.
- `apps/p0d/cmd/p0tui` is the [terminal client](docs/user/terminal-client.md). `native/apps/p0-gpui` is the [native client with partial feature coverage](native/apps/p0-gpui/PARITY.md).
- `apps/relay` hosts the relay and account portal. `packages/relay-tunnel` carries traffic between the relay and linked machines.
- `apps/p0server` is the standalone Linux deployment service (`p0s`) and its web panel. It manages [Docker apps](docs/user/p0server.md), persistent storage, databases and public ports. A deploy account alone does not provide a p0code plugin host.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `apps/server/src/plugins` hosts bundled and installed plugins on the selected environment. `packages/plugin-api` defines their API. Initialize the `plugins/*` submodules as described in [18_plugins.md](docs/internals/18_plugins.md).
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| Self-hosted relay                          | [06_relay.md](docs/internals/06_relay.md)                                                                                                                                                         |
| Plugins & the T3 Connect bridge            | [18_plugins.md](docs/internals/18_plugins.md)                                                                                                                                                     |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Host monitoring (hw-ubuntu)

The shared model box is **hw-ubuntu (10.99.1.16)**. From remoteTasker4 it is reached through `/tmp/opencode/hwrun.sh`; elsewhere use the user's SSH setup. Never print credentials.

The one health check is `/home/hw/inkling/monitor.sh` (executable). It exits `0` when healthy and `1` on a problem, appending one summary line per run and one line per anomaly to `/home/hw/inkling/monitor.log`, trimmed to 500 lines. It checks:

- `/health` on `127.0.0.1:8080` returns exactly `{"status":"ok"}`.
- A `llama-server ... --alias` process exists.
- `RssAnon` ≤ 3200 MB and `VmSwap` ≤ 512 MB.
- GPU temp ≤ 88 C and `nvidia-smi` reports ≥ 6000 MiB used.
- Disk `/` ≤ 92%.
- Ollama on `:11434` answers.
- No `FAILED to start` lines in `watch.log`.

**It is not read-only.** On a failed check it runs `watch.sh`, which can kill and restart `llama-server` (up to 4 attempts, with a VRAM drain wait). Run it deliberately—never as a disposable probe in a read-only investigation, never in a loop, never twice in a row to "double check".

`watch.sh` is cron-scheduled (`@reboot` and `*/2 * * * *`); `monitor.sh` is not, so `monitor.log` is not a live status feed and a stale log means nobody ran it. For a read-only answer, check `curl -sf -m 6 http://127.0.0.1:8080/health`, `nvidia-smi --query-gpu=memory.used,temperature.gpu --format=csv,noheader`, and `crontab -l`, and say what you checked.

Do not write another health, GPU, process, or disk status script. If the monitor misses a check, extend `monitor.sh` (preferably behind a `--no-heal` flag) and update this section; a second source of truth is worse than a gap.

Fragilities to respect when editing it:

- The `/health` match is exact string equality.
- `nvidia-smi` parsing assumes a single GPU.
- `monitor.sh` flags anon at 3200 MB while `watch.sh` recycles at 3000 MB, so the monitor rarely sees a pre-recycle state.
- Paths are hardcoded: `/home/hw/llama.cpp/build/bin/llama-server` and `/home/hw/models/*`.
- `run.sh` binds `0.0.0.0:8080` while the uninstalled `inkling.service` binds `127.0.0.1:8080`.
- `server.log` has no rotation, and the 500-line trim has no lock.

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- Follow the user's instructions over repository defaults. Resolve routine choices yourself. Ask only when a decision, access or approval is actually missing.
