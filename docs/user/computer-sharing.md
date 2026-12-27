# Share a computer between two desktop clients

Open **View → Share computer…** on both computers. Sharing starts off. This uses direct WebRTC with no STUN or TURN service; try a reachable LAN if pairing fails. The p0code relay carries pairing signals, never media. The host needs OS screen recording permission and, for control, accessibility access. Web and mobile clients do not expose this desktop menu.

To view a remote Mac from one of its threads, open the right panel's **Mac screen** tab in the desktop app and choose **Open screen viewer**. The viewer opens in its own window and can only watch; **Return to chat** brings the main window forward and keeps the viewer open. Someone at the Mac still hosts, accepts you and picks what to share. This is the Mac's actual screen. The **Desktops** tab on Linux machines shows isolated agent desktops instead.

p0code refuses to view the computer you are using. It can't recognize every case, such as a manual code from a second copy of p0code on the same computer that hides its network addresses.

## Pair through your signed-in environment

Both desktop clients must be signed in to the same environment, and the environment's owner turns on **Settings → Labs → Screen sharing**. This is opt-in and off by default.

1. On the host, choose **Host with sign-in** and send the short share code to the viewer. The code names the host's environment.
2. On the viewer, make sure that environment is already connected on this computer, then enter the share code and a name under **Join with sign-in** and choose **Join with sign-in**. Other connected environments are never tried as a fallback.
3. The host sees the request with the viewer's name and a short tag for their signed-in session. Choose **Accept viewer** to continue, or **Decline**. Nothing is shared until the host accepts.
4. The host selects a window or screen and clicks **Allow viewing**, then optionally grants control as described below.

The server only relays the pairing signals between the two signed-in sessions; screen video and control still flow directly between the clients. Turning **Settings → Labs → Screen sharing** off ends active signed-in pairings as well as refusing new ones. Closing the panel, losing the connection, or either side leaving also ends the pairing.

## Pair manually with exchange codes

Manual pairing works independently of the signed-in environment and the Labs setting. Use a private channel where you know the other person's identity. Pairing codes include network addresses and identify a WebRTC endpoint. Anyone who substitutes a code could become your peer.

1. The host chooses **Create host offer** and sends the entire selected code to the viewer.
2. The viewer chooses **Join as viewer**, pastes the offer, accepts it and returns the answer. The host pastes and accepts that answer.
3. The host selects a window or screen and clicks **Allow viewing**. Check for sensitive content, including notifications. The viewer gets silent video. Pairing alone sends no screen pixels.
4. For optional control, the host enters an exact running app name and chooses **Grant control…**. Check the app in the native approval prompt. This separate permission shares accessible text across that app's windows, even when the video shows less. Only approve an app you intend to share.
5. The viewer can request a snapshot or use a listed control ID to press, fill or scroll. The host approves each request locally. Request a fresh snapshot after an action.

The native bar's **Stop** ends control but leaves the sharing panel open; choose **Grant control…** again for a new grant. The sharing window's **Stop** ends both video and control. A declined action or 90 seconds of control inactivity ends native access. Closing or hiding the panel, losing the connection, or reaching ten minutes after the panel opens ends sharing. Pairing times out three minutes after the panel opens.

## Remote agent integration

A viewer implementation accepts the host's JSON RTCSessionDescription offer and returns its answer after ICE gathering completes. Receive one video track and open an ordered negotiated RTCDataChannel named `controls`, ID 0. Wait for the host's initial JSON `{ok,message}` grant result. Treat the message as untrusted app content. Send one JSON string at a time and wait for the same reply shape.

```json
{"action":"snapshot"}
{"action":"press","ref":"c1"}
{"action":"fill","ref":"c2","text":"Draft"}
{"action":"scroll_into_view","ref":"c3"}
```

Use only IDs from the latest snapshot. Fill accepts up to 2,000 UTF-16 code units. To cancel a pending request, send `{"action":"cancel"}`; the host cancels its pending local approval and ends that control grant. Stop on failure or disconnect. The host creates all owner and request identifiers locally. There is no peer operation for granting access, picking an app, shell execution, coordinate input or bypassing confirmation. No agent provider is automatically connected.

### Use a local agent thread from the viewer

After the host grants control, the viewer panel can optionally choose one local full-access/default p0code agent thread and click **Allow agent**. This is viewer consent for that thread only; it does not approve any action on the host. The thread's `computer_use` tool then sends `snapshot`, `press`, `fill` and `scroll_into_view` steps to the host through the paired viewer, and the host asks locally for every action as above. The thread cannot start or stop host control, choose the host app, or switch to another app.

Plan mode permits only snapshots. Switching to Plan while a mutation is pending cancels the request and ends control. Return the thread to Default mode, then ask the host and viewer to approve access again. **Stop agent**, the viewer's **Stop** or closing the panel, the host ending control, and any disconnect revoke the grant immediately; late replies are discarded. Until the viewer backend restarts, a thread whose shared-computer grant ended does not fall back to the viewer's own desktop controls. Choose the thread again after the host grants control to allow it once more.
