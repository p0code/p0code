# Share with another agent from your phone

Let Muse or another agent that supports MCP work with your p0code machine. You share a link,
the agent opens a sign-in page, and you approve it with a one-use code from your phone.

## Guest link or agent link

Open a thread's menu and choose **Share with guest**, then pick one under **Share via**:

- **Guest link** lets one person follow this thread in a browser. See [Guest links](./guest-links.md).
- **Agent (MCP)** connects an agent to the machine. It covers **every project and thread on that
  machine**, not just the thread you opened.

The menu item appears when [Guest links](./guest-links.md) are turned on for the machine.

## Connect an agent

1. Choose **Agent (MCP)**, then **Share MCP link** or **Copy MCP link**. The link holds no code or
   key and gives no access by itself. **Share** writes a short request you can send straight to an
   agent such as Muse.
2. Add the link to the agent as a remote MCP server with OAuth, if it does not do that itself.
3. Choose what the agent can do and tap **Create approval code**.
4. When the agent opens the sign-in page, check that it names the agent you started, then enter the
   code. The code carries the access level you chose.

Keep the code to yourself. Anyone who has both the link and a live code can sign in an agent.

## Access levels

- **Read only** is selected first. The agent can read projects and threads and cannot change
  anything.
- **Supervised**, **Auto-accept edits** and **Auto** also let it start, message and stop threads, up
  to that [permission mode](./permission-modes.md).
- **Full access** lets it run commands, edit files and change settings without asking. The app asks
  you to confirm first.

Your phone can only offer levels its own connection holds and your organization allows. No level
lets an agent manage access or pair other devices.

## Expiry and revoking

- A code works once and expires after 5 minutes. **Cancel code** ends it sooner. Closing the sheet
  does not.
- A connected agent keeps its access for 30 days, then has to sign in again.
- To end access sooner, open **Agent (MCP)** again and choose **Revoke** under **Agents with
  access**. The list includes [linked environments](./remote-access.md#link-another-environment).
  You can also revoke in **Settings → Sharing & access** on web or desktop.
- **Stop sharing** on a guest link does not affect agents, and revoking an agent does not affect a
  guest.

## If it doesn't work

- **No HTTPS address**: agents only sign in over HTTPS. Set up a
  [self-hosted relay](./remote-access.md#self-hosted-relay), or connect the phone through another
  HTTPS address. A Tailscale address only works for agents on your tailnet, so cloud agents such as
  Muse need the relay or another public address.
- **This phone cannot approve agents**: its connection lacks the Manage access permission. Create a
  code in **Settings → Sharing & access** on the host, or pair the phone again with full access.
- **Older p0code**: update the machine. Older versions cannot limit a code to one agent.
- **The code was already used or expired**: create another. If you did not use it, check **Agents
  with access** and revoke anything you do not recognize.

See [Outside agents](./outside-agents.md) for setup in specific apps and what connected agents can
do.
