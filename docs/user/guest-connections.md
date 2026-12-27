# Share a thread or connect another agent

Open the thread menu or command palette and choose **Share with guest**. Under **Share via**,
choose **Guest link** for a person following this thread or **MCP link** for an outside agent.
The menu requires [Guest links](./guest-links.md) to be enabled in **Settings → Sharing & access**
on the machine running the thread.

## Invite a person

Choose **Guest link → Create link**. Copy the link and send it privately. It works once and
expires after 24 hours. Creating a new link ends the previous share.

Open the invitation in a browser. To join in the desktop app, choose **Open in p0code desktop**,
check the host address, then choose **Open as guest**. If the app doesn’t open, return to the
same browser tab. Enter your name and choose **Join** in the app or the browser.

Only **Join** uses the invitation. After joining, reopen the original link in the same browser
or use **Open in p0code desktop** again on the same computer. To switch between the browser
and desktop after joining, ask the owner for a new invitation.

The guest sees this thread’s conversation and attachments. Command output and private reasoning
stay hidden. Review each proposed message and its files before choosing **Send** or **Dismiss**.
**Stop sharing** ends guest access immediately.

## Connect an agent

An MCP connection covers **projects and threads across the environment**. Even **Read only**
allows the agent to read other threads. Use a guest link when someone should see only one thread.

1. Choose **MCP link** and copy the URL. Give it to an agent that supports remote MCP with OAuth.
   The URL alone grants no access.
2. Choose **Agent access**. Start with **Read only**. To let the agent send messages or start
   work, choose the lowest [permission mode](./permission-modes.md) that fits.
3. When the agent opens its sign-in page, check the host and the agent’s name. Choose **Get code**
   in p0code and enter the one-use code on that page. Keep the code out of chat and agent prompts.

Use **Cancel code** to invalidate an unused code. Closing the dialog leaves the code valid until
it expires. Revoke a connected agent in **Settings → Sharing & access** on the same environment.
Stopping a guest share leaves agent access unchanged.

Cloud agents need a public HTTPS address such as a [self-hosted relay](./remote-access.md#self-hosted-relay).
A private HTTPS address works only for agents on that network. If approval is unavailable, check
that the host is up to date and your connection has **Manage access** and the permissions you want
to grant. See [Outside agents](./outside-agents.md) for setup in specific apps.
