# Switch another thread’s account

Changing either permission requires `access:write`. In **Settings → Labs**, enable **Agent account switching** on the target machine. It starts off. This grants every local full-access thread in default interaction mode permission to change the account of other idle threads, even across unrelated projects. To also allow outside MCP clients, enable **Agent account switching for outside clients**. It also starts off and only takes effect together with **Agent account switching**. Turn either off to revoke permission for future calls. The new account may receive conversation history and incur charges.

Outside clients must connect directly, be approved for full access, and not be narrowed below full access or default interaction mode. Linked environments and linked calls are refused.

Use a local provider instance ID from `orchestrator_capabilities`. For example, call `t3_thread_switch_account` with `{"threadId":"thread-123","accountId":"workCodex"}`. The result contains only those IDs. Never supply a password, token, model, options or environment ID.

A local thread caller and the target must be visible in the same profile. An outside client may switch only a target visible in the active profile. The caller’s and target’s projects (or the target’s project for an outside client) must allow the accounts. Linked calls, linked threads, native subagents, archived targets, pending or ongoing moves, read-only copies of moved threads, active or queued turns and background work are refused. The server requires the same Claude, Codex or Antigravity driver and an exact, non-custom model ID in both catalogs. An alias or missing catalog cannot trigger a fallback. Destination health and sign-in come from the server’s provider snapshots.

Switching preserves the target’s model and options. It starts no turn. The normal account change releases the old session and opens a new one on the next turn. Where supported, the provider can resume native history. This does not clear the conversation.

## Compatibility with outside MCP clients

Outside clients can still read a thread with `t3_thread_configure`. They can no longer replace its provider, model or non-mode options, even with full access. This also applies when a local thread configures another thread. To change session mode with full access, read the selection first and preserve the exact provider ID, model ID and other options. Substituting a model alias is refused. Outside clients can call only `t3_thread_switch_account` for account switching, and only with the separate Labs consent above. No other thread-only tool is opened to them.
