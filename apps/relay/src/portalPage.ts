// The standalone Node relay has no Effect runtime. Hash the inline script for its CSP.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type { RelayUser } from "./state.ts";

// A setup link opened in a browser carries its token in the fragment, which the relay never sees.
const setupLinkScript = `
const banner = document.querySelector("#setup-link");
const link = banner.querySelector("input");
const copy = banner.querySelector("button");
const show = () => {
  const valid = /^#enroll=[A-Za-z0-9_-]+$/.test(location.hash);
  banner.hidden = !valid;
  link.value = valid ? location.origin + "/" + location.hash : "";
  copy.textContent = "Copy link";
};
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(link.value);
    copy.textContent = "Copied";
  } catch {
    link.select();
    copy.textContent = "Copy manually";
  }
});
addEventListener("hashchange", show);
show();
const workspace = document.getElementById("workspace");
if (workspace && banner.hidden) location.replace(workspace.href);`;

export const portalHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // Same-origin form posts must retain their Origin for the server's CSRF check.
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${NodeCrypto.createHash("sha256").update(setupLinkScript).digest("base64")}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
};

function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// The relay ships without a web build, so these mirror the default theme in apps/web/src/index.css.
const styles = `
:root{color-scheme:light dark;--background:oklch(99.2% 0 0);--foreground:oklch(21% .006 285.885);--card:#fff;--muted-foreground:oklch(55.2% .016 285.938);--accent:oklch(96.7% .001 286.375);--border:oklch(92% .004 286.32);--input:oklch(87.1% .006 286.286);--control:#fff;--primary:oklch(.488 .217 264);--success:oklch(69.6% .17 162.48);--error:oklch(63.7% .237 25.331);--error-foreground:oklch(50.5% .213 27.518)}
@media(prefers-color-scheme:dark){:root{--background:#000;--foreground:oklch(97% 0 0);--card:#111;--muted-foreground:oklch(70.8% 0 0);--accent:rgb(255 255 255/6%);--border:rgb(255 255 255/8%);--input:rgb(255 255 255/11%);--control:rgb(255 255 255/4%);--primary:oklch(.571 .21 264);--error-foreground:oklch(70.4% .191 22.216)}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;min-height:100dvh;display:flex;flex-direction:column;background:var(--background);color:var(--foreground);font:14px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;overflow-wrap:anywhere}
header{height:52px;flex:none;display:flex;align-items:center;gap:12px;padding:0 max(20px,env(safe-area-inset-right)) 0 max(20px,env(safe-area-inset-left));border-bottom:1px solid var(--border)}
.brand{margin-right:auto;font-size:18px;font-weight:500;letter-spacing:-.025em;color:var(--muted-foreground);text-decoration:none}
.brand b{font-weight:600;color:var(--foreground)}
.status{display:inline-flex;align-items:center;gap:6px;color:var(--muted-foreground);font-size:12px;white-space:nowrap}
.status:before{content:"";flex:none;width:6px;height:6px;border-radius:50%;border:1px solid var(--muted-foreground)}
.status.online:before{border-color:var(--success);background:var(--success)}
main{width:100%;max-width:46rem;margin:0 auto;padding:32px 20px 48px}
main.signin{max-width:24rem;margin:auto}
h1,h2{margin:0;font-weight:600;letter-spacing:-.01em}
h1{font-size:20px;line-height:25px}
h2{font-size:14px;margin:32px 0 8px}
p{margin:8px 0 0;color:var(--muted-foreground)}
code{font:12px ui-monospace,"SF Mono",Menlo,Consolas,monospace;color:var(--foreground)}
form{margin:0}
label{display:block;margin:16px 0 8px;font-weight:500}
input{width:100%;height:36px;padding:0 11px;border:1px solid var(--input);border-radius:8px;background:var(--control);color:inherit;font-family:inherit;font-size:16px}
button,.button{display:inline-flex;flex:none;align-items:center;justify-content:center;min-height:32px;padding:0 11px;border:1px solid var(--input);border-radius:8px;background:var(--control);color:inherit;font-family:inherit;font-size:14px;line-height:20px;font-weight:500;text-decoration:none;white-space:nowrap;cursor:pointer}
button:hover,.button:hover,.machine:hover .button{background:var(--accent)}
button.primary{width:100%;min-height:36px;margin-top:20px;border-color:var(--primary);background:var(--primary);color:#fff}
button.primary:hover{background:color-mix(in srgb,var(--primary) 90%,var(--background))}
button.ghost{border-color:transparent;background:none;color:var(--muted-foreground)}
button.ghost:hover{background:var(--accent);color:var(--foreground)}
button.danger{color:var(--error-foreground)}
a.quiet,summary{color:var(--muted-foreground);font-size:12px;text-underline-offset:3px;cursor:pointer}
a.quiet:hover,summary:hover{color:var(--foreground)}
:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.alert{margin-top:16px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--error) 32%,transparent);border-radius:8px;background:color-mix(in srgb,var(--error) 8%,transparent);color:var(--error-foreground)}
.footer{margin-top:24px;text-align:center}
.title{display:flex;align-items:baseline;gap:12px}
.title h1{margin-right:auto}
.group{list-style:none;margin:20px 0 0;padding:0;border:1px solid var(--border);border-radius:12px;background:var(--card)}
h2+.group,h2+p+.group{margin-top:12px}
.group>li+li{border-top:1px solid var(--border)}
.machine,.account{position:relative;display:flex;align-items:center;gap:12px;padding:12px 16px}
.machine>div,.account>div{flex:1;min-width:0}
.machine strong,.account strong{display:block;font-weight:500}
small{display:block;color:var(--muted-foreground);font-size:12px;line-height:16px}
.machine .button:after{content:"";position:absolute;inset:0}
.machine .button:focus-visible{outline:none}
.machine:has(.button:focus-visible){outline:2px solid var(--primary);outline-offset:-2px;border-radius:11px}
.empty{padding:32px 16px;text-align:center;border:1px solid var(--border);border-radius:12px;background:var(--card);margin-top:20px}
.empty p{max-width:26rem;margin-inline:auto}
details{padding:0 16px 12px}
details button{margin-top:12px}
.setup{width:calc(100% - 40px);max-width:46rem;margin:20px auto 0;padding:12px 16px;border:1px solid var(--border);border-radius:12px;background:var(--card)}
.setup div{display:flex;gap:8px;margin-top:10px}
.setup input{min-width:0;font:12px ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.setup button{min-height:36px}
@media(pointer:coarse){button,.button,button.primary,input,.setup button{min-height:44px}a.quiet{display:inline-block;padding:12px 0}summary{padding:12px 0}details{padding-bottom:0}details[open]{padding-bottom:12px}}
@media(max-width:480px){main{padding-top:24px}.machine .status{display:none}.machine.offline .status{display:inline-flex}.update{flex-wrap:wrap}.update>div{flex-basis:100%}}
`;

function page(
  title: string,
  content: string,
  { signedIn = false, narrow = false }: { signedIn?: boolean; narrow?: boolean } = {},
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · p0code</title>
<style>${styles}</style>
</head>
<body>
<header><a class="brand" href="/" aria-label="p0code"><b>p0</b>code</a><span class="status online">Relay reachable</span>${signedIn ? '<form method="post" action="/portal/logout"><button class="ghost">Sign out</button></form>' : ""}</header>
<section class="setup" id="setup-link" hidden aria-label="Machine setup link">
<strong>This link adds a machine to the relay</strong>
<p>In p0code on that machine, paste it into Settings → Sharing &amp; access → Self-hosted relay. Keep it private.</p>
<div><input readonly aria-label="Setup link" autocomplete="off" spellcheck="false"><button type="button" aria-live="polite">Copy link</button></div>
</section>
<main${narrow ? ' class="signin"' : ""}>
${content}
</main>
<script>${setupLinkScript}</script>
</body></html>`;
}

const alert = (error?: string) =>
  error ? `<div class="alert" role="alert">${escape(error)}</div>` : "";

export function signInPage(host: string, accounts: boolean, error?: string): string {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
${
  accounts
    ? `<p>Open your machines on ${escape(host)}.</p>
${alert(error)}
<form method="post" action="/portal/login">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button class="primary">Sign in</button></form>`
    : `<p>${escape(host)} has no accounts yet. Open p0code at your machine’s own address or with its pairing link.</p>${alert(error)}`
}
<div class="footer"><a class="quiet" href="/portal/operator">Operator sign-in</a></div>`,
    { narrow: true },
  );
}

export function operatorSignInPage(host: string, error?: string): string {
  return page(
    "Operator sign-in",
    `<h1>Operator sign-in</h1>
<p>Manage accounts and machines on ${escape(host)}. Get a one-time code with <code>p0relay admin</code> on the relay host.</p>
${alert(error)}
<form method="post" action="/portal/operator">
<label for="code">One-time code</label><input type="password" id="code" name="code" autocomplete="one-time-code" required>
<button class="primary">Continue</button></form>
<div class="footer"><a class="quiet" href="/">Back to your machines</a></div>`,
    { narrow: true },
  );
}

export function updateCodePage(code: string): string {
  return page(
    "Relay update",
    `<h1>Relay update code</h1>
<p>Paste this into <strong>Review updates</strong> in p0code within five minutes. It works once and can only update this relay.</p>
<label for="update-code">Update code</label>
<input id="update-code" readonly autocomplete="off" spellcheck="false" value="${escape(code)}">
<p>Generating a new code cancels the unused one.</p>
<div class="footer"><a class="quiet" href="/">Back to your machines</a></div>`,
    { signedIn: true, narrow: true },
  );
}

interface PortalMachine {
  slug: string;
  online: boolean;
  owner: string | null;
}

// Never put the credential in a request URL or redirect header. The machine's app
// consumes and clears the fragment during auth bootstrap.
export function workspacePage(host: string, slug: string, code: string | null) {
  const url = new URL("https://" + slug + "." + host + "/?relayWorkspace=1");
  if (code) url.hash = new URLSearchParams({ token: code }).toString();
  return page(
    "Opening p0code",
    `<p>Opening your workspace…</p><a class="button" id="workspace" rel="noreferrer" href="${escape(url.href)}">Open p0code</a> <a class="quiet" href="/portal">All machines</a>`,
    { signedIn: true, narrow: true },
  );
}

function machineRow(host: string, { slug, online, owner }: PortalMachine, operator: boolean) {
  const name = escape(slug);
  const address = escape(`${slug}.${host}`);
  return `<li><div class="machine ${online ? "online" : "offline"}">
<div><strong>${name}</strong><small>${address}${operator ? " · " + (owner ? escape(owner) : "No account") : ""}</small></div>
<span class="status${online ? " online" : ""}">${online ? "Online" : "Offline"}</span>
${online && !operator ? `<form method="post" action="/portal/open"><button name="slug" value="${name}" aria-label="Open p0code on ${name}">Open</button></form>` : online ? `<a class="button" href="https://${address}/" rel="noreferrer" aria-label="Open p0code on ${name}">Open</a>` : ""}
</div>${
    operator
      ? `<details><summary>Revoke access…</summary>
<p>This disconnects ${name} and reserves its address for the same machine key. Link the machine again to restore access.</p>
<form method="post" action="/portal/revoke"><button class="danger" name="slug" value="${name}">Revoke ${name}</button></form></details>`
      : ""
  }</li>`;
}

function machineList(host: string, machines: PortalMachine[], operator: boolean): string {
  if (!machines.length)
    return `<div class="empty"><strong>No machines yet</strong><p>${
      operator
        ? "Linked machines appear here."
        : "In p0code on your computer, open Settings → Sharing &amp; access → Self-hosted relay and sign in with this account."
    }</p></div>`;
  return `<ul class="group">${machines
    .toSorted((a, b) => Number(b.online) - Number(a.online))
    .map((machine) => machineRow(host, machine, operator))
    .join("")}</ul>`;
}

const title = (heading: string, detail: string, refresh: string) =>
  `<div class="title"><h1>${heading}</h1><a class="quiet" href="${refresh}">Refresh</a></div><p>${detail}</p>`;

const onlineCount = (machines: PortalMachine[]) =>
  machines.length
    ? ` · ${machines.filter((machine) => machine.online).length} of ${machines.length} online`
    : "";

export function machinesPage(
  host: string,
  machines: PortalMachine[],
  viewer: { username: string; canUpdate: boolean },
  updatesEnabled: boolean,
): string {
  return page(
    "Machines",
    `${title("Machines", escape(viewer.username) + onlineCount(machines), "/portal")}
${machineList(host, machines, false)}
${
  viewer.canUpdate && updatesEnabled
    ? `<h2>Relay updates</h2>
<ul class="group"><li class="account update"><div><strong>Update this relay</strong><small>Use a one-time code in Review updates. Updating briefly disconnects every machine.</small></div>
<form method="post" action="/portal/update-code"><button>Generate update code</button></form></li></ul>`
    : ""
}`,
    { signedIn: true },
  );
}

function permissionForm(user: RelayUser, allowed: boolean, enabled: boolean): string {
  if (!allowed && (!enabled || user.disabled)) return "";
  return `<form method="post" action="/portal/update-permission">
<input type="hidden" name="username" value="${escape(user.username)}">
<input type="hidden" name="createdAt" value="${user.createdAt}">
<button name="action" value="${allowed ? "revoke" : "allow"}">${allowed ? "Revoke updates" : "Allow updates"}</button>
</form>`;
}

export function operatorPage(
  host: string,
  machines: PortalMachine[],
  users: RelayUser[],
  updateAccounts: ReadonlySet<string>,
  updatesEnabled: boolean,
): string {
  const accounts = users.map((user) => {
    const count = machines.filter((machine) => machine.owner === user.username).length;
    return `<li class="account"><div><strong>${escape(user.username)}</strong><small>${count} ${count === 1 ? "machine" : "machines"}${user.disabled ? " · Disabled" : ""}</small></div>${permissionForm(user, updateAccounts.has(user.username), updatesEnabled)}</li>`;
  });
  return page(
    "Relay operator",
    `${title("Relay operator", escape(host) + onlineCount(machines), "/portal/operator")}
<h2>Machines</h2>
${machineList(host, machines, true)}
<h2>Accounts</h2>
${
  accounts.length
    ? `${updatesEnabled ? "<p>Accounts with update access can restart this relay to update it, which briefly disconnects every machine. They get no other operator access.</p>" : ""}
<ul class="group">${accounts.join("")}</ul>`
    : "<p>No accounts yet. Add one with <code>p0relay user add name</code> on the relay host.</p>"
}`,
    { signedIn: true },
  );
}
