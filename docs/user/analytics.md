# Analytics

p0code sends no product analytics by default. If you want to share basic usage with T3 Tools, the
makers of T3 Code, turn on the optional **T3 analytics** plugin. The data goes to T3's servers at
`ingest.t3.codes`, not to p0code.

## Turn it on or off

Open **Settings → Plugins**, switch on **T3 analytics** and confirm. The choice applies to that
environment only and stays on across restarts. The plugin's status shows when it last sent.

Switch it off to stop. That cancels anything still being sent or retried, and sends nothing to say
you turned it off. Events T3 already received can't be recalled from p0code.

If the server runs with `DO_NOT_TRACK=1`, `T3CODE_TELEMETRY_ENABLED=false` or
`T3CODE_TELEMETRY_TIER=off`, the plugin refuses to start.

## What it sends

One event when you turn it on, each time the server starts, and every 24 hours while it runs:

- that a p0code server is running
- the p0code version, marked `+p0code`, and its release channel
- a random ID, new for each event, and the time

It doesn't send code, prompts, responses, file paths, hostnames, emails, account or provider
details, credentials, or anything about your projects and threads. Events carry no install or
device ID.

T3's servers see your IP address when they receive an event, as with any web request. T3 says it
uses the address to deliver requests and limit abuse, and doesn't store it with these events. What
happens after an event arrives is up to T3; see its
[usage data page](https://github.com/pingdotgg/t3code/blob/main/docs/user/telemetry.md).

Agents you run in p0code, and other plugins, have their own data policies.
