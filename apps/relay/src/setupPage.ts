// The standalone Node relay has no Effect runtime. Hash the inline script for its CSP.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

const copyScript = `
const address = document.querySelector("#address");
const copy = document.querySelector("#copy");
copy.hidden = false;
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(address.value);
    copy.textContent = "Copied";
  } catch {
    address.select();
    copy.textContent = "Copy manually";
  }
});`;

export const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${NodeCrypto.createHash("sha256").update(copyScript).digest("base64")}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
};

export function setupPage(host: string, loginAvailable: boolean): string {
  // Use the configured relay address, never a forwarded host or the requested path.
  const origin = new URL("https://" + host).origin.replaceAll('"', "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>p0code relay · Setup</title>
<style>
:root{color-scheme:dark;--ink:#f3f5f4;--dim:#a7b6c0;--rule:#30404c;--mint:#73e3ce}
*{box-sizing:border-box}
body{margin:0;background:#10181f;color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{width:min(100% - 40px,680px);margin:auto;padding:clamp(24px,6vh,70px) 0}
header,.bar,footer{display:flex;align-items:center;gap:12px}
header,footer{justify-content:space-between}
header{font-weight:650;letter-spacing:-.03em}
svg{vertical-align:middle;margin-right:8px;color:var(--mint)}
a{color:var(--mint);text-underline-offset:4px;font-size:14px;font-weight:500;letter-spacing:0}
h1{font-size:clamp(32px,6vw,52px);letter-spacing:-.055em;line-height:1.1;margin:44px 0 12px}
h1:before{content:"";display:inline-block;background:var(--mint);width:.3em;height:.3em;border-radius:50%;vertical-align:middle;margin:0 .4em .12em 0}
p{color:var(--dim);margin:4px 0}
label,footer,summary{font-size:14px}
label{display:block;margin:26px 0 7px;font-weight:600}
.bar{background:#1c2933;border:1px solid #40525e;padding:8px;border-radius:10px;margin-bottom:30px}
input,code,pre{font:14px/1.5 ui-monospace,monospace}
input{color:var(--ink);background:none;border:0;min-width:0;flex:1;padding:6px}
button{border:0;border-radius:6px;padding:10px 16px;background:var(--mint);color:#10232b;font:600 14px system-ui;cursor:pointer}
:focus-visible{outline:3px solid #91cdff;outline-offset:3px}
ol{list-style:none;padding:0;counter-reset:steps}
li,details,footer{border-top:1px solid var(--rule);padding:18px 0}
li{counter-increment:steps;position:relative;padding-left:44px}
li:before{content:counter(steps,decimal-leading-zero);position:absolute;left:0;top:21px;color:var(--mint);font:14px ui-monospace,monospace}
h2{font-size:18px;margin:0;letter-spacing:-.02em}
strong,code,pre{color:var(--ink);font-weight:500}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#091116;padding:12px;border-radius:6px}
summary{cursor:pointer;font-weight:600}
footer{color:var(--dim);flex-wrap:wrap}
</style>
</head>
<body>
<main>
<header><span><svg aria-hidden="true" width="34" height="24" viewBox="0 0 34 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="5" cy="12" r="3"/><path d="M8 12h6c6 0 4-8 11-8M14 12c6 0 4 8 11 8"/><circle cx="28" cy="4" r="3"/><circle cx="28" cy="20" r="3"/></svg>p0code relay</span><a href="/">Check again</a></header>
<h1>Relay reachable</h1>
<p>This browser reached the relay over HTTPS. Check each machine’s connection in p0code.</p>
<label for="address">Relay URL</label>
<div class="bar"><input readonly id="address" value="${origin}"><button hidden id="copy" aria-live="polite">Copy URL</button></div>
<ol>
${
  loginAvailable
    ? ""
    : `<li><h2>Set up a relay login</h2>
<p>No login is configured yet. In the relay’s Docker Compose directory, run</p>
<pre>docker compose exec relay node apps/relay/src/cli.ts user add admin</pre>
<p>On Debian, run <code>hhh-relay user add admin</code>. Choose a password, then select <strong>Check again</strong>. Already have an enrollment token? Skip this step.</p></li>`
}
<li><h2>Link a machine</h2>
<p>On the computer running your agents, open <strong>Settings → Sharing &amp; access → Self-hosted relay</strong>. Paste the relay URL and sign in with your relay account or use a one-time enrollment token.</p></li>
<li><h2>Pair your device</h2>
<p>Wait for <strong>Connected</strong> and <strong>Certificate: ready</strong>. Create a pairing link on that machine. Scan its QR code on your phone or paste the pairing link into <strong>Settings → Environments → Add</strong> on another computer.</p></li>
<li><h2>Find another machine</h2><p>Link both machines with the same relay account. In <strong>Settings → Environments → Add → Remote link</strong>, choose the other machine and enter its pairing code. Token-only links skip discovery.</p></li>
</ol>
<details><summary>Relay works but a machine won’t connect?</summary>
<p>Check that the hostname and its wildcard DNS record point to your public IP. Forward HTTP on port 80 without redirecting certificate requests. Pass TLS on port 443 through unchanged.</p>
<p>Run the relay diagnostics from the Compose directory.</p>
<pre>docker compose exec relay node apps/relay/src/cli.ts doctor</pre>
<p>On a Debian installation, run <code>hhh-relay doctor</code>.</p></details>
<footer><span>${loginAvailable ? "Password sign-in available" : "Token enrollment only"}</span><a href="https://github.com/p0code/p0code/blob/main/docs/operations/02_relay-setup.md">Setup guide ↗</a></footer>
</main>
<script>${copyScript}</script>
</body></html>`;
}
