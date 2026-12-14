# p0code for Android

This is the standalone Kotlin and Jetpack Compose Material 3 client. It installs alongside the upstream-compatible app in `apps/mobile`, which remains the iOS source. Android 8.0 (API 26) or later is required.

## Connect

Start a draft on the home screen and link a server when you’re ready. Linking does not send your draft. Choose a saved server or one of the following options.

- **Direct pairing** — Open Sharing & access on the host. Scan the QR code or paste its one-time link. Check the destination before connecting.
- **Self-hosted relay** — Use the machine’s public HTTPS address (for example, `https://desk.relay.example`) and one-time pairing code, or scan its regular pairing QR. The relay’s admin address and registration token are for linking the host to the relay, not pairing a phone. See [remote access](../../docs/user/remote-access.md).
- **Unofficial T3 Connect** — [Enable the bridge](../../docs/user/t3-connect-bridge.md) on your computer. Start T3 sign-in on the phone, confirm the code in a browser, return to the app and select a machine. If prompted, approve the phone on that machine and retry. The account token and signing key are temporary. Only the paired machine session is saved. This optional route uses Clerk and T3 services and can pass through Cloudflare. It does not provide end-to-end encryption.

Use HTTPS. The only cleartext exception is device loopback for local testing. Plain LAN HTTP and untrusted certificates are unsupported.

Paired machines use the host's bearer session over TLS. Android Keystore protects saved sessions. Forget removes the local copy. To revoke access use Sharing & access on the host. If a session expires, pair again.

## Threads

When you reconnect, the app opens the thread list unless you have a new prompt ready. Tap the list icon in a chat or swipe from the left edge to search, filter by project, and open another thread. Wide screens keep the list beside the conversation. Tap **+** to start another thread.

Open tabs keep receiving updates in the background. Closing a tab stops its live view on this phone. The thread and any running work stay on the server. The app remembers the open tab IDs for each paired server and reconnects to the last one on launch. Replies are kept in memory while switching tabs. Restarting the app clears unsent text.

New thread starts in the selected project root with approval-required mode. Check the provider account and model before sending. The client supports text and simple one-time approvals. For attachments, provider-specific requests, worktrees, terminal access, or older history outside the supplied snapshot, use the full client.

## Build

Install JDK 17, Android SDK Platform 36, and Build Tools 36.0.0. Set `ANDROID_HOME` or use Android Studio. From this directory run:

```sh
./gradlew testDebugUnitTest lintDebug assembleDebug
```

Install `build/outputs/apk/debug/p0code-debug.apk`. Debug builds use `dev.p0code.mobile.debug` and keep their data separate from release builds. For a local emulator, forward the server port with `adb reverse tcp:3773 tcp:3773` and use a pairing URL for `127.0.0.1:3773`.

## Distribution

The release workflow builds an unsigned universal APK, then signs it in a separate step with Android Build Tools. See the [release runbook](../../docs/operations/03_release.md#android-signing). Install updates from GitHub Releases over the previous APK. Both release channels use `dev.p0code.mobile` and the same certificate. The release workflow run number provides a monotonically increasing Android version code.
