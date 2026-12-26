# Speak directly to an agent

On web and desktop, you can send your voice or an existing clip to an [ACP agent](./providers-acp.md) that accepts audio. The agent receives the sound itself. For an editable transcript, use [dictation](./voice-input.md) as usual.

1. Start a chat with a text message so the agent can report its capabilities.
2. Open the paperclip menu and choose **Audio prompt…**.
3. Record up to one minute or choose an audio file. Play it back to check what the agent will hear. **Cancel** discards the local preview.
4. Choose **Attach audio prompt** to upload the clip to your p0code server. You can still remove it from the draft. Add any instructions and send the message.

**Audio can use additional provider quota or incur charges.** You choose separately for each clip. The clip stays with the sent message like other attachments, so people who can view the shared conversation may be able to hear it. Removing a draft clip prevents sending it to the agent.

## If the option is missing

Use a single agent in an existing chat with file uploads enabled. The option appears when the connected agent [advertises audio support](https://agentclientprotocol.com/protocol/initialization). A new or disconnected session may need a text message first. The microphone also needs permission and a secure browser connection. You can choose a file when recording is unavailable.

Attach one clip at a time, up to 10 MiB or the server's smaller upload limit. Format support depends on the agent and model. If you switch agents or support changes before delivery, remove the clip and use dictation or attach it again in a supported chat.

The regular file picker, drag and drop, and paste still attach ordinary files. They do not request an [ACP audio block](https://agentclientprotocol.com/protocol/content). As with other files, an agent with filesystem access may be able to open them.
