# p0code Native — experimental macOS WKWebView shell

An Objective-C + WKWebView desktop shell that sits **alongside** the Electron
app (`apps/desktop`). It replaces nothing and ships nowhere; Electron stays
the product. Adapted from jasonkneen/n3code's MIT-licensed shell (see
`LICENSE-NOTICE.md`). Full feature accounting: [`PARITY.md`](./PARITY.md).

## How it works

```
p0code-native.app (ObjC + scriptc core, ~2 MB shell-only)
  ├─ spawns: node apps/server/dist/bin.mjs --bootstrap-fd 0   (untouched server)
  │            └─ bootstrap envelope built by the scriptc core (core/)
  ├─ WKWebView  →  http://127.0.0.1:<free-port>/#/            (the real web UI)
  │    └─ document-start WKUserScript injects window.desktopBridge
  │         (packages/contracts DesktopBridge shapes, native replies over
  │          webkit.messageHandlers.p0native)
  └─ preview tabs: child WKWebViews overlaid at rects the injected script
     reports for [data-preview-viewport] hosts
```

State is isolated: home defaults to
`~/Library/Application Support/p0code-native/` (never `~/.p0code`), port is a
free-probed loopback port. The server is Node from this checkout
(`apps/server/dist`); the shell does not bundle Node/libnode.

## Build & run

```bash
# once: build server + web in this checkout
vp run --filter p0 build
vp run --filter @t3tools/web build

# build the shell (.app in apps/desktop-native/dist/)
vp run build:desktop-native

# dev: build-if-needed + launch against this checkout's server build
vp run dev:desktop-native

# measure .app size + RSS (shell + WebContent/GPU/Networking + node server)
node apps/desktop-native/scripts/measure.mjs

# headless smoke: boots server, loads UI, probes desktopBridge, writes a PNG
P0_NATIVE_SMOKE=1 P0_NATIVE_HOME=/tmp/p0native-home \
  apps/desktop-native/dist/p0code-native.app/Contents/MacOS/p0code-native
```

Prereqs: Xcode CLT (clang + SDKs), `scriptc` (devDependency; its install
script is allow-listed in `pnpm-workspace.yaml`), Node 26 via `vp`.

## Environment knobs

| Var                                                                               | Effect                                                                                                   |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `P0_NATIVE_HOME`                                                                  | Native home dir (server `t3Home` root). Default: Application Support/p0code-native.                      |
| `P0_NATIVE_PORT`                                                                  | Fixed server port (default: free-probed).                                                                |
| `P0_NATIVE_SERVER_ENTRY` / `P0_NATIVE_NODE`                                       | Override server entry / node binary.                                                                     |
| `P0_NATIVE_REPO_ROOT`                                                             | Repo root hint for entry resolution.                                                                     |
| `P0_NATIVE_SKIP_SERVER=1` (+ `P0_NATIVE_SERVER_URL`, `P0_NATIVE_BOOTSTRAP_TOKEN`) | Attach to an already-running server instead of spawning.                                                 |
| `P0_NATIVE_DEV_URL`                                                               | Load a dev frontend URL (e.g. Vite) instead of the server-served UI.                                     |
| `P0_NATIVE_SMOKE=1`, `P0_NATIVE_SMOKE_PNG`                                        | Smoke probe + snapshot path.                                                                             |
| `P0_NATIVE_BUNDLE_SERVER_WEB=1`                                                   | Bundle script also copies server/web dist into the `.app` (not self-contained — see bundle script note). |
| `P0_NATIVE_BUNDLE_NODE=1`                                                         | Bundle the resolved node binary into Resources.                                                          |

## Layout

- `macos/main.m` — the shell: window/menus, server spawn, bridge dispatch,
  preview tabs. (`--self-test` exercises the scriptc core ABI headlessly.)
- `core/` — scriptc-compiled TS core (window state, zoom, preview tab list,
  bootstrap envelope, URL normalization). 100% static (`check:core`).
- `scripts/` — `build-core`, `build-macos`, `bundle-macos`, `dev`, `measure`,
  `verify` (node:test: static core, ABI self-test, codesign, real-server
  bootstrap + token-exchange round-trip).

## Known big gap

Agent browser tools (`preview_*`) ride CDP in Electron and **cannot attach to
WKWebView guests**. Human preview browsing works; agent driving does not.
See the top of `PARITY.md`.
