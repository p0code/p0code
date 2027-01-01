# Environment authentication

The environment issues its own sessions and enforces their capabilities. Cloud identity and relay
enrollment belongs to a separate trust boundary, described in [self-hosted relay](./06_relay.md). Nothing
the relay holds is an environment login. See [SECURITY.md](../../SECURITY.md) for the overall threat
model.

## Scoped sessions and delegation

- **Narrowing only.** Pairing delegates a set of scopes. Exchanging a bootstrap credential can
  narrow a grant, never widen it. Client labels and device metadata have no authorization role.
- **`access:write` hands out what the session holds and revokes anything.** Every route that
  returns a credential to the caller requires `access:write` and every scope that credential
  carries: a pairing link, an MCP sign-in approval, a link code from a linked environment, a
  guest link (which reads a thread), and a public tunnel's link (`terminal:operate` for a port,
  `filesystem:read` for a file or folder). Revoking is not capped by the caller's scopes.
- **Why the default grant includes management scopes.** `terminal:operate` and
  `orchestration:operate` already grant OS-user execution (which can invoke `t3 auth session issue`),
  so withholding access or relay management from the default grant would not be a real boundary.
  Narrower clients receive explicit scopes.
- **No recoverable secrets in read models.** Only the creation response returns a raw pairing
  credential; access listings expose metadata only.
- **DPoP binding.** Browser cookies, bearer tokens, and DPoP tokens share the scoped session model.
  DPoP binds tokens to a client proof key; an invalid proof must fail rather than fall back to
  bearer auth. Plain paired DPoP sessions renew in place so live sockets and Sharing & access rows
  stay stable; CLI and desktop sessions never self-renew so revoking/unlinking cuts
  them off.
- **WebSocket tickets and per-RPC authorization.** Bearer and DPoP clients mint short-lived tickets
  over authenticated HTTP so long-lived tokens never appear in socket URLs. DPoP RPC tickets stay
  proof-key bound at upgrade. A successful handshake grants no extra authority: every RPC declares
  and checks its required scope in [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts).
- **Secret references need `providers:manage`.** A request that names a secret for the server to
  read needs `providers:manage` on top of its method's scope, whether the reference is saved in
  settings or used once, as in a secret request answered with a reference. Typed values need only
  the method's scope. Clients hide the secret provider picker from sessions without it.
- **Project scripts need `orchestration:operate`.** The host runs a saved project script itself,
  on worktree creation and on settle, so saving one needs `orchestration:operate` on top of
  `settings:write`, whether it arrives in a settings patch or a project update.
- **Backward-compatible scope evolution.** Token exchange intersects requested scopes with the
  pairing grant, dropping retired/unknown names and failing before consuming a link if none remain.
  Stored grants are never expanded when scopes split. Auth responses preserve legacy `scopes`
  alongside exact `permissions` so older clients and servers stay compatible.

## Non-standard principals

- **Guest links are not sessions.** [GuestShareService](../../apps/server/src/guest/GuestShareService.ts)
  issues HMAC tokens bound to one share in the thread projection—never `SessionStore` rows—so no
  RPC, WebSocket, or MCP route can accept one. Closing, replacing, or archiving the share revokes
  every token. Guest routes also require the environment to still serve the link's hostname through its relay link or public origin (never rely
  on the request `Host` header alone).
  Guest snapshots, live events, history, and item details use an explicit public projection; unknown
  events are dropped. Command output is owner-only and the guest output route returns 404.
- **MCP clients (`mcp-client`) are a separate audience.** Outside agents authenticate on `/mcp` via
  PKCE OAuth ([McpOAuth](../../apps/server/src/auth/McpOAuth.ts)), with stateless client
  registration so unauthenticated callers cannot grow server state. Users grant read-only access or
  a runtime-mode ceiling rather than raw scopes. Every non-`/mcp` HTTP and WebSocket route rejects
  `mcp-client` sessions (except the read-only thread relay and client-pairing routes restricted to
  [peer links](./05_remote.md#peer-links)). Every MCP tool must statically declare its access level in
  [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), and thread-only tools must still
  refuse outside callers in handlers—hiding from tool listings is only discovery. A workflow run
  picks its own modes, so only a caller at the broadest mode a thread may run in here (full access,
  or an administrator's ceiling below it) can start or change runs, change what workflows store, or
  read webhook paths. Narrower callers can still read runs.
- **Local MCP commands belong to one provider session.** Only its current credential can use
  its gateway routes. Matching workspaces, providers and settings can share discovery replies
  on disk. Never persist credentials, command arguments or environment settings in those files.
- **A project's worktree layout commands run only as a person approved them.** The commands come
  from the project folder's `t3.json` and run as the server's OS user, so each runs only after a
  client session holding `terminal:operate` approved its exact text for that project.
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) is the only place they run and
  checks the approval, managed policy, and who asked at every run. Recording an approval is a
  client RPC only: `t3code/no-layout-command-approval-writes` keeps the write side out of every
  other module, MCP tools included. For an agent's own worktree request, a thread below Full access
  gets neither these commands nor the project's setup script, approved or not. The asking thread's
  modes are read when each is about to run, a thread recorded above the administrator's
  `maxRuntimeMode` is not in Full access, and neither is an asking thread that can no longer be
  read. A command that waited for another one's turn is checked again, who asked, file and
  approval, before it starts; one refused then ran nothing, so the project's `remove` does not run
  for it either.
- **A repository's push hooks run for an agent below Full access only as a person approved
  them.** `pull_request_create` pushes as the server's OS user, and Git would run the checkout's
  `pre-push` and `reference-transaction` hooks, which the agent may have written. By the rule
  above for who is in Full access, a thread below it gets every Git command of that call with
  hooks off (`GitVcsDriver.RepositoryHooks`), except the push itself once a person approved the
  hooks by a digest of their contents. Hooks are the files in the hooks directory and the ones
  Git's configuration defines (`hook.<name>.command` with `hook.<name>.event`, which Git 2.54 and
  later run, read from every configuration file Git reads and whatever those include). Off means
  `-c core.hooksPath=/dev/null` on the command line and `hook.<name>.enabled=false` for each
  configured hook. `git remote` is the exception: it never reads `core.hooksPath`, so its ref
  changes (`set-head`, `rename`, `remove`) start `.git/hooks/reference-transaction` regardless.
  Write those refs with `symbolic-ref` or `update-ref`. The driver reads the hooks again as its
  last step before starting that push. If they are not the approved ones, nothing is pushed and
  the person is asked about the hooks as they are now; if none is left to run, the push goes ahead
  with hooks off and no request. A hook file or a setting that cannot be read (anything but a
  missing file) fails the push: unknown never counts as no hook.
  The approved push gets a hooks directory of its own for as long as it runs, made under
  `push-hooks` in the server's state directory (outside every checkout, and not the system temp
  directory), holding one launcher per approved hook that starts the hook by its own path (so
  husky's `$0`-relative lookups still work); a file that appears among the repository's hooks
  during the push is not run, and every configured hook but the approved ones is disabled. Git
  skips a hook file it may not execute and pushes without it, so before Git starts the driver
  writes one more script there the same way and runs it. Unless that script ran and exited 0
  (the directory is on a `noexec` mount, the run was refused, or it did not end in time), nothing
  is pushed and the tool says the hooks could not be started. That is checked for the launchers
  only: a hook the launcher cannot start in turn fails the push in Git, as any failing hook does.
  Windows has no such permission and is not checked. The digest covers what it names and no more: each configured
  hook's name, command and the points of the push that start it, each hook file Git starts and, where that file is the shim husky 9
  and Vite+ install (`. "$(dirname "$0")/h"`), the runner `h` beside it and the script of the
  hook's name one directory up, such as `.husky/pre-push`. A named file edited after that last
  read and before Git starts it runs as edited, as does a configured hook added in that time.
  Only hooks are limited: other programs Git's configuration can name for a push, such as
  `core.sshCommand`, a credential helper or a remote helper, run as configured.
  The tool asks by MCP elicitation
  ([`McpClientInput`](../../apps/server/src/mcp/McpClientInput.ts)): a sessionless client is
  answered with the request and calls the tool again with the reply, so a handler that asks must
  be safe to run from the start twice. It reads that reply before any push
  (`McpClientInput.answered`): a decline pushes nothing, whatever the hooks are by then. A call
  asks at most three times; the request's state carries the count, so it holds across a
  sessionless client's calls. A client that cannot be asked gets the push with hooks off.
  The Claude and Codex adapters never answer a request T3 Code's own tool made, whatever the
  turn's runtime mode and whatever was allowed for the session: it always reaches the person.
  In those threads the approval is the person's answer in the app, not the client's reply. The
  request is kept with the thread's MCP session under an id of its own and the state it was
  asked for; the adapter, which receives the person's pending-request response, leaves the
  answer with the thread's requests that ask that message; and the tool pushes only when the
  request the reply names (by the id in its state) holds an approval for that state. That reads
  the request once and ends it. A reply of "accept" for a request the person did not approve,
  or one that is gone because the server restarted or the thread's session was replaced, pushes
  nothing: the tool fails saying T3 Code has no approval from the person, and the next call
  asks again. A decline or cancel in the reply pushes nothing whatever the app recorded.
  For a client T3 Code shows no request for (an outside MCP client that declared elicitation,
  or a provider whose adapter does not pass on the person's answer), the client's reply is all
  there is and is taken as the person's answer.
  What those files go on to run, such as a package script or a file they source, is not part of
  the digest, so an approval is for the named files and not for everything the push executes.
- **Git work nobody asked for starts no repository hooks.** An agent in any mode may have written
  them, so background fetches, automatic pulls, the storage sweep and review guides run with hooks
  off. Git a person starts, such as Pull, runs them as usual.
- **Peer-link client pairing.** Only a full-access peer link may mint a one-time client pairing on
  the linked environment (since full-access agents can already run `t3 auth pairing create`). The
  linked side enforces this itself, and the operation stays a human-triggered RPC/HTTP route rather
  than an MCP tool. The same route mints a code that links another environment at a chosen access
  level, and the linking side's RPC requires the caller to hold that level's scopes.

### Desktop frontend selection

The [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) authorizes code and future edits to run with the desktop bridge and the existing app origin. Keep this decision outside renderer IPC, synced settings, deep links and agent tools. The desktop preference pins a canonical build folder or a development server origin and worktree public key. A URL alone cannot establish which checkout now owns a port.

The [Vite plugin](../../apps/web/vite/desktopFrontend.ts) keeps its signing key outside the served tree. The [desktop proxy](../../apps/desktop/src/electron/FrontendServer.ts) verifies fresh proofs for the connection and assets before serving them on the desktop origin. Vite hot reload notifications use the normal WebSocket, so use a trusted network. After a disconnect, the desktop keeps the override and reconnects only to the same pinned key. Once it installs the new instance, new requests reject the old one; per-request challenges already stop replayed proofs. The renderer can check whether an override is active and restore the bundled frontend. Only the native picker can select a new source.

### Reusable dev credential

Web development servers can accept a fixed `T3CODE_DEV_AUTH_TOKEN` across worktrees and ports on one
hostname (see the [development runbook](../operations/00_development.md#reusable-dev-credential)). It
grants administrative access and is ignored by desktop and non-development servers.

Each environment hashes the value into its own database record and keeps independent SQLite state,
signing keys, and revocation state. Normal credentials always take precedence: a rejected normal
credential never falls back to the reusable dev credential.

## `p0d` on a filesystem socket

`p0d serve --socket` has no network listener, and a request on the socket that carries no credential
acts as the owner with administrative scopes. The socket's `0700` folder is therefore the whole
sign-in ([`socket_unix.go`](../../apps/p0d/internal/server/socket_unix.go)): never forward raw
connections into it or put it somewhere shared. Anything that already runs as the same OS user can
open it, as it could read the desktop bootstrap secret. The loopback listener `p0d` opens for
webviews and browsers serves signed asset URLs without a session
([`socket.go`](../../apps/p0d/internal/server/socket.go)); widening it would hand that port the
owner's rights or a way around them.

A self-hosted relay does not change that: its streams go straight into the Node server's HTTP
server, never through `p0d`, so a visitor is judged by the Node server's own credentials and
cannot reach the socket's owner path. `p0d` reaches that server as a session only by sending the
random `X-P0d-Internal-Token` it started it with; a request with a wrong token is refused rather
than treated as having none. Keep it that way: never let `p0d` forward relay traffic, and never
accept an address (loopback, a forwarded header) as a credential, since relay streams look local.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory,
or a folder a worktree links in from outside it). Writes stay inside the workspace root, symlinks
included; see [`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, and because `filesystem:read` is checked only at mint time, an issued
URL remains valid until it expires even if the session or grant is revoked.

## Credential storage

Server credentials (signing keys, share/MCP/asset keys, peer links, provider auth, self-hosted
relay tunnel and ACME/TLS private keys, and plugin secrets) are `0600` files in the `secrets`
directory, as in stock T3 Code. Only `P0CODE_SECRET_BACKEND=keychain` moves them to the OS keychain
(macOS Keychain, Windows Credential Manager, Linux Secret Service) via
[`ServerSecretStore.ts`](../../apps/server/src/auth/ServerSecretStore.ts) and
[`credentialKeychain.ts`](../../packages/shared/src/credentialKeychain.ts), namespaced by a hash
of the resolved `secrets` directory so multiple homes never collide. Values larger than Windows
Credential Manager's 2.5 KiB limit are chunked transparently.

Nothing else may touch the keychain without that setting, including `p0d` and the T3 Code import:
a macOS prompt waits for someone at the computer, and a server driven remotely has nobody there.
`p0d` also bounds how long a request waits for a keychain answer.

With the keychain backend the server cannot authenticate anyone until the keychain answers, so an
unanswered prompt fails startup after a bounded wait instead of falling back to files, which would
mean new keys. All calls share one queue
([`createKeychainGate`](../../packages/shared/src/credentialKeychain.ts)): a native call cannot be
cancelled and holds one of Node's few IO threads, so nothing else starts behind it. That thread also
blocks `process.exit()` and a natural exit; a process that gives up must signal itself
([`keychainExit.ts`](../../apps/server/src/keychainExit.ts)). A write already handed to the OS can
still complete after its caller was told it failed.

- **Replay-marker exception.** Single-use replay markers and nonces (`dpop-proof-*`,
  `cloud-mint-jti-*`, `cloud-mint-nonce-*`, `cloud-health-jti-*`, `cloud-health-nonce-*`) are not
  credentials, can number in the thousands, and rely on atomic filesystem creation, so they stay as
  files in `userdata/secrets/` with either backend.
- **Moving to the keychain.** With the keychain backend, existing credential `.bin` files are
  written to the keychain on startup, verified by read-back, and then deleted. A keychain that cannot
  be used then fails startup rather than falling back to files.
- **Desktop and mobile.** Desktop seals its saved environment and catalog secrets with Electron
  `safeStorage` (keychain-backed key); mobile uses `expo-secure-store` (iOS Keychain / Android
  Keystore).
- **Desktop prompts on macOS.** The synchronous `safeStorage` calls, `isEncryptionAvailable`
  included, freeze the main process while a Keychain prompt is open. macOS therefore uses the
  asynchronous API, which reads the same key on a worker thread and keeps the same data format.
  Every encrypt and decrypt is gated on a bounded availability check, because the calls themselves
  wait without limit; while it fails, sealed data is left untouched. Electron reads the key once per
  run, so a refusal lasts until restart. Linux stays synchronous: its asynchronous providers answer
  a refusal by falling back to a built-in key, which would make saved data look unreadable. See
  [`ElectronSafeStorage.ts`](../../apps/desktop/src/electron/ElectronSafeStorage.ts).
