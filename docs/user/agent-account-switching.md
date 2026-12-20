# Switch another thread’s account

In **Settings → Labs**, enable **Agent account switching** on the target machine. It starts off. This grants every local full-access thread in default interaction mode permission to change the account of other idle threads, even across unrelated projects. Turn it off to revoke permission for future calls. The new account may receive conversation history and incur charges.

Use a local provider instance ID from `orchestrator_capabilities`. For example, call `t3_thread_switch_account` with `{"threadId":"thread-123","accountId":"workCodex"}`. The result contains only those IDs. Never supply a password, token, model, options or environment ID.

The caller and target must be visible in the same profile. Both projects must allow the accounts. Linked calls, outside clients, native subagents, archived targets, pending or ongoing moves, read-only copies of moved threads, active or queued turns and background work are refused. The server requires the same Claude, Codex or Antigravity driver and an exact, non-custom model ID in both catalogs. An alias or missing catalog cannot trigger a fallback. Destination health and sign-in come from the server’s provider snapshots.

Switching preserves the target’s model and options. It starts no turn. The normal account change releases the old session and opens a new one on the next turn. Where supported, the provider can resume native history. This does not clear the conversation.

## Compatibility with outside MCP clients

Outside clients can still read a thread with `t3_thread_configure`. They can no longer replace its provider, model or non-mode options, even with full access. This also applies when a local thread configures another thread. To change session mode with full access, read the selection first and preserve the exact provider ID, model ID and other options. Substituting a model alias is refused. Only eligible local threads can use `t3_thread_switch_account`.
