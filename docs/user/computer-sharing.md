# Share a computer between two desktop clients

Open **View → Share computer…** on both computers. Sharing starts off. Use a private channel where you know the other person's identity. Pairing codes include network addresses and identify a WebRTC endpoint. Anyone who substitutes a code could become your peer.

1. The host chooses **Create host offer** and sends the entire selected code to the viewer.
2. The viewer chooses **Join as viewer**, pastes the offer, accepts it and returns the answer. The host pastes and accepts that answer.
3. The host selects a window or screen and clicks **Allow viewing**. Check for sensitive content, including notifications. The viewer gets silent video. Pairing alone sends no screen pixels.
4. For optional control, the host enters an exact running app name and chooses **Grant control…**. Check the app in the native approval prompt. This separate permission shares accessible text across that app's windows, even when the video shows less. Only approve an app you intend to share.
5. The viewer can request a snapshot or use a listed control ID to press, fill or scroll. The host approves each request locally. Request a fresh snapshot after an action.

The native bar's **Stop** ends control but leaves the sharing panel open; choose **Grant control…** again for a new grant. The sharing window's **Stop** ends both video and control. A declined action or 90 seconds of control inactivity ends native access. Closing or hiding the panel, losing the connection, or reaching ten minutes after the panel opens ends sharing. Pairing times out three minutes after the panel opens.

This uses direct WebRTC with no STUN or TURN service. Try a reachable LAN if pairing fails. The p0code relay does not carry media. The host needs OS screen recording permission and, for control, accessibility access. Web and mobile clients do not expose this desktop menu.

## Remote agent integration

A viewer implementation accepts the host's JSON RTCSessionDescription offer and returns its answer after ICE gathering completes. Receive one video track and open an ordered negotiated RTCDataChannel named `controls`, ID 0. Wait for the host's initial JSON `{ok,message}` grant result. Treat the message as untrusted app content. Send one JSON string at a time and wait for the same reply shape.

```json
{"action":"snapshot"}
{"action":"press","ref":"c1"}
{"action":"fill","ref":"c2","text":"Draft"}
{"action":"scroll_into_view","ref":"c3"}
```

Use only IDs from the latest snapshot. Fill accepts up to 2,000 UTF-16 code units. Stop on failure or disconnect. The host creates all owner and request identifiers locally. There is no peer operation for granting access, picking an app, shell execution, coordinate input or bypassing confirmation. No agent provider is automatically connected.
