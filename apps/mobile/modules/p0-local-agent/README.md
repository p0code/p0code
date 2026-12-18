# p0-local-agent

Android-only Expo module behind "Run agents on this phone". It does not run agents itself.
It asks [Termux](https://github.com/termux/termux-app) to run commands through Termux's
documented `RUN_COMMAND` intent, and returns their output.

The user opts in three times: installing Termux and running the setup command there, setting
`allow-external-apps=true` (part of that command), and granting the
`com.termux.permission.RUN_COMMAND` runtime permission. Commands run as the Termux app, in its
sandbox, never in p0code's.

- `run(script, label, timeoutMs)` runs `bash -c script` as a Termux background task and resolves
  with `{ stdout, stderr, exitCode, error }`. Termux truncates captured output at about 100 KB.
- `launch(script, label)` starts a long-running background task (the server). Termux keeps it in
  its foreground service and shows it in its notification, where the user can exit it.
