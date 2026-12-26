import { pageHeaders, relayBrand } from "./setupPage.ts";
import type { RelayUser } from "./state.ts";

export const portalHeaders = {
  ...pageHeaders,
  // Same-origin form posts must retain their Origin for the server's CSRF check.
  "referrer-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
};

function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function page(title: string, content: string, identity?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · p0code relay</title>
<style>
:root{color-scheme:dark;--ink:#f3f5f4;--dim:#a7b6c0;--rule:#30404c;--mint:#73e3ce;--panel:#1c2933;--base:#10181f}
*{box-sizing:border-box}
body{margin:0;background:var(--base);color:var(--ink);font:15px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
main{width:min(100% - 36px,800px);margin:auto;padding:clamp(22px,6vh,64px) 0}
header,.row,nav{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{justify-content:space-between;border-bottom:1px solid var(--rule);padding-bottom:18px;font-size:16px;font-weight:650;letter-spacing:-.03em}
svg{vertical-align:middle;margin-right:8px;color:var(--mint)}
a,summary{color:var(--mint);text-underline-offset:4px;font-size:14px;font-weight:550;letter-spacing:0;cursor:pointer}
h1,h2{line-height:1.1;letter-spacing:-.045em;margin:0}
h1{font-size:clamp(32px,6vw,44px);margin:0 auto 0 0}
h2{font-size:22px;margin:34px 0 16px}
p{margin:10px 0 20px;color:var(--dim)}
code,small{font:14px/1.5 ui-monospace,monospace}
code{color:var(--ink)}
small{display:block;color:var(--dim);margin-top:3px}
label{display:block;margin:16px 0 6px;font-weight:550}
button,input,.open{border-radius:8px;border:1px solid var(--rule);font:inherit;color:inherit;background:var(--panel);padding:10px 14px}
input{width:100%;font-size:16px}
button,.open{cursor:pointer;font-size:14px;font-weight:600;text-decoration:none}
button:hover,.open:hover{border-color:var(--mint)}
:focus-visible{outline:3px solid #91cdff;outline-offset:3px}
.signin{max-width:420px;margin:clamp(36px,9vh,90px) auto 0}
.signin button,.open{color:var(--base);background:var(--mint)}
.signin button{width:100%;margin:20px 0}
.signin details{margin-top:10px;padding-top:18px;border-top:1px solid var(--rule)}
.identity{margin:36px 0 8px}
ul{padding:0;list-style:none;margin:0}
li{border-top:1px solid var(--rule);padding:18px 0}
.machine{position:relative;flex:1;min-width:160px;padding-left:23px}
.machine:before{content:"";position:absolute;top:7px;left:0;width:10px;height:10px;border-radius:50%;border:1px solid var(--dim)}
.online:before{border-color:var(--mint);background:var(--mint);box-shadow:0 0 0 4px #73e3ce14}
strong{font-size:17px;letter-spacing:-.02em}
.status{font-size:13px;color:var(--dim);margin-left:10px}
.online .status{color:var(--mint)}
.manage{margin:12px 0 0 23px}
.manage summary{color:var(--dim)}
.danger,[role=alert]{color:#ffb4ad}
.account{justify-content:space-between;padding:10px 0}
@media(max-width:520px){.machine{flex-basis:100%}.open{margin-left:23px}header{gap:10px}.manage{margin-top:16px}}
</style>
</head>
<body><main>
<header>${relayBrand}<nav><a href="/">Setup</a>${identity ? '<form method="post" action="/portal/logout"><button>Sign out</button></form>' : ""}</nav></header>
${identity ? `<small class="identity">${escape(identity)}</small><div class="row"><h1>${title}</h1><a href="/portal">Refresh</a></div>` : ""}
${content}
</main></body></html>`;
}

export function signInPage(accounts: boolean, error?: string, operator = false): string {
  return page(
    "Sign in",
    `<section class="signin"><h1>Relay portal</h1>
${error ? `<p role="alert">${escape(error)}</p>` : ""}
${
  accounts
    ? `<p>Sign in with your relay account to find your machines.</p>
<form method="post" action="/portal/login">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" autocapitalize="none" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button>Sign in</button></form>`
    : "<p>This relay has no password accounts. Use the pairing link from your machine to open p0code.</p>"
}
<details${!accounts || operator ? " open" : ""}><summary>Operator sign-in</summary>
<p>Run <code>p0relay admin</code> on the relay host. The private code works once within five minutes.</p>
<form method="post" action="/portal/operator">
<label for="code">One-time code</label><input type="password" id="code" name="code" autocomplete="one-time-code" required>
<button>Sign in as operator</button></form></details></section>`,
  );
}

interface PortalMachine {
  slug: string;
  online: boolean;
  owner: string | null;
}

export function updateCodePage(code: string): string {
  return page(
    "Relay update",
    `<section class="signin"><h1>Relay update</h1>
<p>Paste this private code in p0code’s <strong>Review updates</strong>. It works once within five minutes and can only update this relay.</p>
<label for="update-code">Update code</label>
<input id="update-code" readonly autocomplete="off" spellcheck="false" value="${escape(code)}">
<p>Generating a new code cancels the unused one.</p>
<a href="/portal">Back to machines</a></section>`,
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

export function machinesPage(
  host: string,
  machines: PortalMachine[],
  viewer:
    | { username: string; canUpdate: boolean }
    | { users: RelayUser[]; updateAccounts: ReadonlySet<string> },
  updatesEnabled: boolean,
): string {
  const operator = "users" in viewer;
  const counts = new Map<string, number>();
  const rows = machines
    .map(({ slug, online, owner }) => {
      if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
      const name = escape(slug);
      const address = escape(`${slug}.${host}`);
      return `<li><div class="row">
<div class="machine${online ? " online" : ""}"><strong>${name}</strong><span class="status">${online ? "Online" : "Offline"}</span>
<small>${address}${operator ? " · " + (owner ? escape(owner) : "No account") : ""}</small></div>
${online ? `<a class="open" href="https://${address}/" target="_blank" rel="noopener noreferrer">Open p0code ↗</a>` : ""}
</div>
${
  operator
    ? `<details class="manage"><summary>Revoke access…</summary>
<p>This disconnects ${name} and reserves its address for the same machine key. Link the machine again to restore access.</p>
<form method="post" action="/portal/revoke"><button class="danger" name="slug" value="${name}">Revoke ${name}</button></form></details>`
    : ""
}
</li>`;
    })
    .join("");
  const accounts = operator
    ? `<h2>Relay accounts</h2>${updatesEnabled && viewer.users.length ? "<p>Allow trusted accounts to generate update codes. Updating restarts this relay and briefly disconnects every machine. These accounts get no other operator privileges.</p>" : ""}${
        viewer.users.length
          ? `<ul>${viewer.users
              .map((user) => {
                const { username, disabled } = user;
                const count = counts.get(username) ?? 0;
                return `<li class="row account"><span>${escape(username)}${disabled ? " · Disabled" : ""}</span><small>${count} ${count === 1 ? "machine" : "machines"}</small>${permissionForm(user, viewer.updateAccounts.has(username), updatesEnabled)}</li>`;
              })
              .join("")}</ul>`
          : "<p>No relay accounts yet. Run <code>p0relay user add name</code> on the relay host to create one.</p>"
      }`
    : viewer.canUpdate && updatesEnabled
      ? `<h2>Relay updates</h2>
<p>Use a one-time code in p0code’s <strong>Review updates</strong>. Updating this relay briefly disconnects all linked machines.</p>
<form method="post" action="/portal/update-code"><button>Generate update code</button></form>`
      : "";
  return page(
    "Machines",
    `${rows ? `<p>${machines.filter((m) => m.online).length} of ${machines.length} online. Each machine checks pairing when you open p0code.</p><ul>${rows}</ul>` : '<p>No machines linked yet. <a href="/">Link a machine</a> to see it here.</p>'}${accounts}`,
    operator ? "Relay operator" : `Relay account · ${viewer.username}`,
  );
}
