# p0code Native (WKWebView) — parity vs the Electron desktop app

Status key: **done** = implemented and exercised in the smoke run ·
**partial** = implemented with reduced fidelity or known gaps ·
**missing** = stubbed/no-op/absent (degrades cleanly where the web UI allows).

Electron remains the shipping app. Nothing here replaces it; this shell sits
alongside (`apps/desktop-native/`, branch `native-shell-port`), adapted from
jasonkneen/n3code's MIT-licensed Objective-C shell + scriptc core
(see `LICENSE-NOTICE.md`). The server is the untouched `apps/server`
(doorway: `--bootstrap-fd 0` envelope, same as Electron).

## The one fundamental gap

**WKWebView has no Chrome DevTools Protocol.** Electron's preview/agent
browser features hang off `webContents.debugger`:
`apps/desktop/src/preview/CdpRelay.ts` fabricates a Chromium target graph so
the server's Playwright-style agent tools (`preview_*`: act, snapshot,
evaluate, screencast recording, network/console events, passkey mediation)
can drive a guest page, and `DesktopBrowserHost.ts` shares that one debugger
attachment with the server (`apps/server/src/preview/ServerBrowserPage.ts`).

None of that can attach to a WKWebView guest. What WK gives us instead —
`evaluateJavaScript`, injected user scripts, `takeSnapshot` — covers naive
DOM evaluation and screenshots, but there is no input-event stream, no
cross-origin frame sessions, no screencast, no network/console capture, and
no focus emulation. **Agent browser control in the native shell is missing**
until either (a) the server grows a WKWebView eval/input transport, or
(b) a Chromium guest is kept for automation alongside the native shell.
Basic human browsing in preview tabs works (see G).

## A. Bridge core, identity, settings (`ipc/methods/window.ts`, `clientSettings.ts`, `connectionCatalog.ts`)

| Feature                                                       | Status  | Notes                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window.desktopBridge` exposure                               | done    | Document-start `WKUserScript` + `webkit.messageHandlers.p0native`; async invoke/reply + native→JS events replace `contextBridge`/`ipcRenderer`. Sync getters are cached JS values (no `sendSync` in WK).                   |
| Branding / platform / system locale / preferred languages     | done    | Hardcoded darwin + `NSLocale`; branding reports baseName `p0code`, stage `Experimental`.                                                                                                                                   |
| Client settings get/set                                       | done    | JSON file in the native home (`native/client-settings.json`).                                                                                                                                                              |
| Connection catalog                                            | partial | Read/write works, but **plaintext JSON** (owner-only file) in the native home. Electron encrypts via safeStorage; Keychain backing is the follow-up. Not compatible with Electron's encrypted file (separate home anyway). |
| Legacy Chromium localStorage migration                        | missing | Would need a LevelDB reader for the Electron profile; fresh origin instead.                                                                                                                                                |
| `getPathForFile`                                              | partial | WK `File` has no path; returns `""`. Native drag-into-app absolute paths are lost (drag-out is also missing, D).                                                                                                           |
| Database migration progress                                   | partial | Always `null` (web treats as "not migrating").                                                                                                                                                                             |
| Custom frontend (`isCustomFrontend`/`restoreBundledFrontend`) | partial | Always bundled frontend; restore is a resolving no-op.                                                                                                                                                                     |

## B. Local backend & environments (`backend/`, `localEnvironment.ts`, `serverExposure.ts`, `sshEnvironment.ts`, `wsl.ts`)

| Feature                                     | Status              | Notes                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spawn local server                          | done                | `NSTask` node + `apps/server/dist/bin.mjs --bootstrap-fd 0`, bootstrap envelope built by the scriptc core; free-probed loopback port; own home dir. Bearer exchange via `/oauth/token` token-exchange grant.                      |
| Backend status/control                      | partial             | Reports `embedded`/`legacy-node` status; start/stop/restart control the spawned task. No `p0d` driver, no launchd service install, no backend pool/recovery; `updateConfig` returns current status unchanged.                     |
| Local-environment bootstraps + bearer token | done                | Injected `primary` bootstrap; `getLocalEnvironmentBearerToken()` exchanges on demand (verified in smoke).                                                                                                                         |
| Local environment enabled toggle            | partial             | Persisted flag only; no service stop/relaunch semantics.                                                                                                                                                                          |
| Host environment ID                         | partial             | Returns `null`.                                                                                                                                                                                                                   |
| Server exposure (LAN / Tailscale Serve)     | partial             | Mode persisted; switching mode restarts the server with the new host binding. Tailscale flag passed through the bootstrap envelope (server runs `tailscale serve` itself). Advertised endpoints report the loopback/LAN endpoint. |
| SSH environments                            | partial             | `discoverSshHosts`/`resolveSshHost` parse `~/.ssh/config`. Descriptor/session HTTP passthroughs are basic. **`ensureSshEnvironment` errors** — no `ssh -W` tunnel, no password-auth prompts (`onSshPasswordPrompt` never fires).  |
| WSL                                         | missing (macOS N/A) | Disabled state returned; correct on macOS.                                                                                                                                                                                        |

## C. Window shell, menus, lifecycle (`window/`, `app/`)

| Feature                                          | Status             | Notes                                                                                                                                                                |
| ------------------------------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main window, bounds persistence, min size        | done               | `NSWindow` + frame autosave + scriptc core bounds state; transparent titlebar (web draws its own chrome).                                                            |
| App/Edit/View/Window menus                       | done               | Standard macOS roles (undo/redo/cut/copy/paste/select-all), Reload, Zoom In/Out/Actual Size, Full Screen, Minimize. Menu strings are English-only (no gt-i18n pass). |
| Renderer `onMenuAction`                          | partial            | Native menu actions act natively; renderer menu-action events (e.g. new-thread from menu) are not dispatched.                                                        |
| Renderer context menus (`showContextMenu`)       | done               | NSMenu built from JS items (labels, checked, disabled, submenus, separators); returns selected id or null.                                                           |
| Native (right-click) webview menu                | partial            | WK default menu; no custom spelling/link/image items.                                                                                                                |
| Quit hold / double-click quit (`onQuitShortcut`) | missing            | Plain Cmd+Q. The listener surface exists; hints never fire.                                                                                                          |
| Graceful quit                                    | partial            | Terminates the spawned server child on quit; no Electron-style shutdown sequencing (nothing else to sequence in v1).                                                 |
| Single-instance lock                             | missing            | macOS multi-instance allowed; two shells on two ports/homes work, on the same home they would contend like two Electron profiles would.                              |
| Thread popouts                                   | partial            | `allowThreadPopout` arms the next `window.open`; `createWebViewWithConfiguration` then creates a real second window. Arbitary popups are denied/opened externally.   |
| Fullscreen state + sync                          | done               | NSWindow fullscreen notifications → bridge events.                                                                                                                   |
| Window zoom                                      | partial            | `WKWebView.pageZoom` (macOS 14+) via menu + `getWindowZoomFactor`; scriptc core tracks the factor.                                                                   |
| Trackpad scroll begin/end                        | missing            | Listeners can register; events never fire (no WK equivalent hooked up).                                                                                              |
| Spellchecker                                     | done (by platform) | WK uses system dictionaries/languages; Electron's language-seeding resolver is moot on macOS.                                                                        |
| Dock notification badge                          | done               | Count via `dockTile.badgeLabel`; custom badge image not rendered.                                                                                                    |
| Renderer crash recovery                          | partial            | `webViewWebContentProcessDidTerminate` → reload.                                                                                                                     |

## D. Dialogs, shell, clipboard (`window.ts` remainder, `fileDrag.ts`, `providerAuth.ts`)

| Feature                                                | Status  | Notes                                                                                                             |
| ------------------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `pickFolder` / `pickProjectFavicon` / `pickThemeFiles` | done    | `NSOpenPanel`. Theme files over 1 MB return empty text like Electron.                                             |
| `openExternal`                                         | done    | `NSWorkspace`, http/https only: Electron also passes known editor deep links; other schemes are refused.          |
| `openSystemSettings` / `checkSystemPermission`         | partial | Opens the Full Disk Access pane URL. Permission **check always returns false** (no public TCC preflight for FDA). |
| Forced theme (`setTheme`)                              | partial | `NSApp.appearance` for chrome; guests get a CSS `color-scheme` approximation.                                     |
| `writeClipboardPng`                                    | done    | `NSPasteboard` PNG (base64 `$u8` over the bridge).                                                                |
| `pasteAsText`                                          | partial | `execCommand('insertText', …)` with pasteboard string; not a true native paste event.                             |
| `readMedia`                                            | done    | `NSURLSession` fetch in native code (bypasses page CORS/CSP), up to 256 MB, bytes returned base64.                |
| File drag-out (`startFileDrag`)                        | missing | Returns `false`.                                                                                                  |
| `restartAudioService`                                  | partial | Resolves `false`; the Chromium audio-service workaround has no WK meaning.                                        |
| `probeRemoteEditors`                                   | partial | Checks for VS Code/Cursor/Zed `.app` bundles only.                                                                |
| Provider auth callbacks                                | partial | `receiveProviderAuthCallback` returns the pasted/redirect URL; no Codex loopback listener or validation.          |

## E. Updates, CLI, import, links (`updates.ts`, `cliCommand.ts`, `t3Import.ts`, `webLinks.ts`, `appActivation.ts`)

| Feature                                            | Status  | Notes                                                                                                                                                                                            |
| -------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auto-update (state/check/download/install/channel) | missing | Returns a well-formed `disabled` state; check/download/install report not-accepted. Use the Electron app to update. (Electron's Mac path is already a plain-TS GitHub updater — portable later.) |
| CLI command install/uninstall/add-to-PATH          | partial | Shim script written under the native home `bin/`; add-to-PATH appends to `~/.zprofile`. Not the Electron build's launcher.                                                                       |
| T3 legacy import + restart                         | missing | `supported: false`; run reports failure.                                                                                                                                                         |
| Deep links (`p0code://…`)                          | partial | URL scheme registered; `application:openURLs:` fires `webLinks.onOpen`. The `appActivation` broker (`onRequest`/`complete`) is no-op only.                                                       |
| Privileged `p0code://` frontend scheme             | missing | The web UI is served from the local server's http origin instead (same-origin secure context on loopback).                                                                                       |

## F. SnapShot & Apple Speech (`snapShot.ts`, `appleSpeech.ts`)

| Feature                      | Status  | Notes                                                                                                                                                                                                             |
| ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SnapShot (⇧⇧ region capture) | missing | State reports `mode: "unavailable"`; config/shortcut/pending ops are harmless stubs, `readSnapShot` errors. A native build could use ScreenCaptureKit + an event tap in-process — that's a subsystem, not a port. |
| Apple Speech dictation       | missing | Bridge member omitted entirely (web feature-detects and hides the UI). Native shell is the natural home for SpeechAnalyzer later.                                                                                 |

## G. Preview browser (`preview.ts`, `Manager.ts`, `DesktopBrowserHost.ts`, `CdpRelay.ts`)

Human browsing mostly works; agent automation does not (see top).

| Feature                                                                         | Status      | Notes                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tab create/close/navigate/back/forward/reload/stop/hard-reload                  | done        | One `WKWebView` per tab; scriptc core tracks the tab list (url/title/visible/zoom).                                                                                                                                                                               |
| Visual embedding                                                                | partial     | Injected JS watches `[data-preview-viewport]` hosts (MutationObserver + interval) and reports `<webview>` rects; native views are overlaid at those rects, scaled by `bounds/innerWidth`. No occlusion/focus choreography like Electron's guest-size negotiation. |
| Tab state events                                                                | done        | Synthesized `DesktopPreviewTabState` (navStatus, canGoBack/Forward, zoom, colorScheme) on navigation callbacks.                                                                                                                                                   |
| Zoom in/out/reset/set                                                           | done        | `pageZoom` per guest (macOS 14+).                                                                                                                                                                                                                                 |
| Color scheme / audio mute                                                       | partial     | CSS `color-scheme` override; JS `muted` toggle on media elements.                                                                                                                                                                                                 |
| Find in page                                                                    | partial     | JS `window.find()`; result counts are 0/1 approximations.                                                                                                                                                                                                         |
| `openDevTools`                                                                  | missing     | `inspectable = YES` gives Safari Web Inspector manually; no programmatic open.                                                                                                                                                                                    |
| Clear cookies / cache                                                           | done        | `WKWebsiteDataStore` data removal (single shared store; no per-partition isolation yet).                                                                                                                                                                          |
| `getPreviewConfig`                                                              | partial     | Synthetic partition string; `preloadUrl: null`.                                                                                                                                                                                                                   |
| Screenshot capture + artifacts (save/read/reveal/copy)                          | done        | `takeSnapshot` → PNG file in native home; read/reveal/copy implemented.                                                                                                                                                                                           |
| Element pick                                                                    | partial     | Injected click-picker via the guest script-message handler; minimal payload (no component stacks/styles like `PickPreload`).                                                                                                                                      |
| Annotation theme/send, annotation voice                                         | partial     | No-op resolves; no in-guest annotation editor.                                                                                                                                                                                                                    |
| Recording (screencast)                                                          | missing     | `startScreencast` returns a `PreviewCaptureFailure` (`capture-unavailable`). `save` writes bytes if a caller has them.                                                                                                                                            |
| Picture-in-picture                                                              | missing     | No-op resolves.                                                                                                                                                                                                                                                   |
| Forwarded shortcuts / pointer events                                            | partial     | Not forwarded; pointer/open-link/find events are not streamed from guests.                                                                                                                                                                                        |
| Port forwards / loopback tunnels                                                | partial     | `forwardPort` returns a 1:1 loopback mapping **without tunnelling** (only correct for the local environment); `sharesLoopback` always true; tunnel-access consent prompts not implemented.                                                                        |
| Browser cookie import                                                           | missing     | No sources; import reports 0 cookies.                                                                                                                                                                                                                             |
| Passkeys in guests                                                              | missing     | WKWebView WebAuthn works top-frame only; Electron's ASAuthorization mediation bridge is absent — embedded sign-in widgets will mostly fail.                                                                                                                       |
| Guest downloads                                                                 | partial     | WK default download handling; no placement or agent-visible download events.                                                                                                                                                                                      |
| **Agent browser tools over CDP (`preview_*` act/evaluate/snapshot/screencast)** | **missing** | **No CDP in WKWebView — see top. This is the blocking gap for agent-driven preview.**                                                                                                                                                                             |

## H. Main-shell-only (no bridge surface)

| Feature                                                                   | Status        | Notes                                     |
| ------------------------------------------------------------------------- | ------------- | ----------------------------------------- |
| Telemetry publisher / renderer-history                                    | missing       | Not rebuilt; low user impact.             |
| Managed policy / observability layers                                     | missing       | Not wired.                                |
| Startup recovery / exit-children / compile cache                          | missing / N/A | Compile cache is Electron/V8-specific.    |
| Linux/Windows behaviour (WSL, primary paste, GNOME/KDE capture, Alt-menu) | N/A           | This shell is macOS-only by construction. |

## Measured (this Mac, Apple Silicon, vs installed Electron)

From `scripts/measure.mjs` (own home + free port, repo server entry):

- `.app` size: native shell-only bundle **2.2 MiB** vs `/Applications/p0code.app`
  **511.8 MiB**. The native number is the ObjC shell + icon + plist only — it
  does **not** bundle Node or the server (launched from this checkout via
  `runtime-paths.json`), so it is not a like-for-like product size.
- RSS 12 s after launch (sum of per-process RSS, Activity-Monitor style):
  **851 MiB total = shell 85 + Node server (repo entry) 373 + WebContent 290 +
  Networking 67 + GPU 36**. The Node server dominates — same as Electron,
  whose server is also Node. Shell-side saving vs Electron's bundled Chromium
  is real but modest at launch; the big win would need the server off Node
  (libnode/scriptc native server, as N3 explored), which this experiment
  deliberately does not do.
- Electron RSS was **not** measured: the installed app was not running from
  `/Applications` at measure time, and we don't launch/restart it.

## Not verified

- Clicking through the full p0code UI (only the onboarding screen was
  rendered and bridge-smoke-tested headlessly; no manual GUI pass).
- Preview tabs visually (overlay rect sync is implemented but was not
  exercised against a real preview page in this session).
- Opening a thread / sending a message (server + auth verified; agent runs not).
- macOS versions older than 14 (`pageZoom`, `inspectable` are guarded but
  untested there).
