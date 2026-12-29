# Bots

Bots give a recurring job a dedicated conversation. They are in beta and off by default. On web or desktop, turn on **Settings → Labs → Beta → Bots**, then open **Settings → Bots**. The switch is saved on each device.

Turning the switch off only hides the Bots section. Your bots, pinned threads, running turns and scheduled tasks carry on. If you made bots before this switch existed, turn it on to manage them again.

Each bot belongs to a profile. For example, keep a release reviewer in Personal and a study partner in School. Switch profiles to see that profile’s bots.

1. Choose **New bot**, give it a name and pick a connected machine. If only one machine is available, it’s already selected. The machine needs **No project** and long-running thread support, and you need permission to create threads and change settings.
2. The bot uses the active profile by default. You can choose another profile that includes the machine, change the model or pick an avatar. Changing the bot’s profile leaves your workspace profile alone.
3. Optionally write starting instructions, then choose **Create and open**. New bots use the machine’s **No project** workspace and request approval for actions by default. Existing bots keep their project folders.
4. Check the model, access and draft before sending. Until you send it, the draft stays on this client. Sent instructions become part of the conversation and follow the model’s usual context limits.

To jump to a bot on web or desktop, open the command palette, choose **Bots** with the **Open thread** description and search by name. The picker includes unpinned bots in your current profile. You can also return to a bot in **Settings → Bots**, in the sidebar or on a paired phone. Drop text, links or files onto a bot there to open its draft. You can also choose **Attach files**. Text appends to the existing draft. Files follow the same size and format rules as other attachments. Review the draft and choose Send when ready.

## Manage a bot

New bots appear as round avatars above your pinned conversations on web and desktop. Select an avatar to open the bot. With the keyboard, use the arrow keys to move between avatars and Enter to open one. Three dots mean it’s working. Hover to see its machine and model. In the chat header, select the avatar to manage the bot.

Bots you group stay with their group. Unpinning a bot keeps it in **Settings → Bots**. Renaming it keeps its avatar, profile and history.

- **Manage bot → Profile** moves just this bot to another profile that includes its machine. The workspace and history stay the same, so check the destination account before continuing. Moving turns off bot messages.
- **Allow messages with other bots** lets two bots use thread messaging when both opt in and share a machine and profile. This starts off disabled. Profiles organize work and do not isolate files or credentials.
- **Remove bot and keep thread** removes the registration. The pin stays in place until you unpin it. The thread follows its project’s profile again. Choose **Resume auto-settle** in the thread menu to restore normal settlement. Manage any schedules separately.

A running turn can continue after you disconnect as long as the host and its p0code server stay running. An idle bot waits for a message or a scheduled task. For recurring work, choose **Scheduled tasks** beside the bot, create a task on the same machine and project and select the bot thread as its destination. Review the schedule and access before saving.

With guest sharing enabled on the host, choose **Share with guest** to review the sharing dialog. The guest can see the thread history and command output. Their messages wait for your approval. Creating a bot alone grants no access.

## See what a bot did

**Activity** under your bots lists the current profile's bots by their latest turn. Open one to load its pending requests, recent turns, changed files and usage for the last 30 days. Turns and files come from the thread's recent history, so older work can be missing, and work by subagents is not counted. Costs are estimates at API list prices. Loading details needs a connected machine, and usage needs permission to read diagnostics.
