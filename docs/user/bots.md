# Captains (preview)

Give a captain a goal in one chat. It delegates work to other threads, follows up on results and reports back. For example, ask it to have one worker reproduce a bug and another review the relevant code. Use **Agents** in the chat to follow the workers.

On web or desktop, turn on **Settings → Labs → Captains**. This replaces the Bots section. Existing bots keep their conversations, profiles and behavior. Turning the switch off hides the section on this device. It does not stop any work.

## Start a captain

- **New conversation** — Open **Settings → Captains → New captain**. Name it and choose a connected machine. You need a server with Captains support and permission to create threads and change settings. You can change the profile and model without switching your window’s profile.
- **Existing conversation** — Open a top-level thread and choose **Make captain** in the command palette. The thread keeps its workspace and history. You can also choose **Make captain** beside an existing bot in Settings.

New captains use **No project**, request approval by default and stay pinned and long-running. Starting instructions open as an unsent draft. Review the model, access and draft before sending. Name the target project and machine when assigning work.

This is an early port of [T3 Captains](https://github.com/pingdotgg/t3code/pull/67294). It uses p0code’s delegated threads and regular chat replies. It cannot yet take ownership of arbitrary running threads or groups, and the chat still shows intermediate work. Use a provider with p0code delegation tools. The server limits the captain’s p0code tools to coordination. The instruction to delegate also covers provider-native tools, but the preview does not disable those tools or isolate files and credentials.

## Manage a captain

Find captains in the command palette or **Settings → Captains**. Drop text or files on a row to review them in a draft. Select the compass in the chat header to return to settings.

- **Manage thread → Profile** moves just this thread. The workspace and history stay the same. Moving or promoting a thread turns off messages between assistants.
- **Allow messages between assistants** lets two registered assistants message each other when both opt in on the same machine and profile.
- **Keep as regular thread** removes the registration. The thread follows its normal profile assignment again. Pins and schedules stay in place. Choose **Resume auto-settle** in the thread menu to restore normal settlement.
- **Scheduled tasks** can run recurring work on the host. Select the same machine, project and thread as the destination. Keep the host and its p0code server running.
- **Share with guest** opens the sharing dialog when guest sharing is enabled. A guest can see chat history and command output. Guest messages wait for your approval.

**Activity** shows recent turns, pending requests, changed files and 30-day usage. It can omit older work and excludes subagent usage. Costs are estimates at API list prices. Details require a connected machine and usage requires permission to read diagnostics.
