# Bots in Labs

Use **Settings → Labs → Bots** on web or desktop to give a recurring job a dedicated conversation. For example, create a release helper that reviews changes each Friday and keeps its earlier recommendations in the same thread.

1. Choose **New bot**, an avatar, a name and a project on a connected machine. Pick a host that stays online. It needs to support long-running threads.
2. Write starting instructions and choose **Create and open**. The bot uses the project folder directly. New bots request approval for actions by default.
3. Check the model, access and draft before sending. Until you send it, the draft stays on this client. Once sent, the instructions are part of the conversation and follow the model's usual context limits.
4. Return to the thread in the sidebar, on a paired phone or in Labs. A running turn can continue after you disconnect as long as the host and its p0code server stay running. An idle bot waits for a message or scheduled task.

For recurring work, choose **Scheduled tasks** beside the bot, create a task on the same machine and project, select the bot thread as its destination and continue that conversation. Review the schedule and access before saving. Manage or stop the schedule separately.

With guest sharing enabled on the host, choose **Share with guest** to review the sharing dialog. The guest can see the thread history and command output. Their messages wait for your approval. Creating a bot alone grants no access.

A bot is an ordinary long-running thread with a title like **🤖 Bot · Scout**. Rename the part after the dot to change its name, or remove the prefix to hide it from Labs without losing the conversation. Choose **Resume auto-settle** in the thread menu to restore normal settlement.
