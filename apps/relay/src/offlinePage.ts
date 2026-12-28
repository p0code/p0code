// Only the web app's documents can mask a proxy error. In particular, opening an API,
// attachment or forwarded site in a browser must still report the original failure.
const APP_PATH =
  /^\/(?:$|(?:devices|settings|threads|projects|draft|linked|workflows|usage|issues|pull-requests|new|wrapped|welcome|pair|guest|connect|connect-agent|approve-agent|[a-f0-9-]{36})(?:\/|$))/;

export function isAppNavigation(
  method: string,
  target: string,
  headers: readonly string[],
): boolean {
  if (method !== "GET" || !APP_PATH.test(target.split("?", 1)[0] ?? "")) return false;
  let document = false;
  let html = false;
  for (const line of headers) {
    if (/^sec-fetch-dest:\s*document\s*$/i.test(line)) document = true;
    if (/^accept:/i.test(line)) {
      html = line
        .slice(7)
        .split(",")
        .some(
          (type) =>
            /^\s*text\/html\s*(?:;|$)/i.test(type) && !/;\s*q=0(?:\.0*)?\s*(?:;|$)/i.test(type),
        );
    }
    if (/^(?:upgrade|transfer-encoding|range):/i.test(line)) return false;
    if (/^content-length:/i.test(line) && !/^content-length:\s*0\s*$/i.test(line)) return false;
    if (/^sec-fetch-mode:/i.test(line) && !/^sec-fetch-mode:\s*navigate\s*$/i.test(line))
      return false;
  }
  return document && html;
}

// A GET form with no action keeps the pairing fragment but replaces the query. Toggle
// a fixed parameter to force a network navigation even when the fragment is unchanged.
// For other deep links preserve the query without echoing its contents into HTML.
function retryControl(target: string): string {
  const start = target.indexOf("?");
  const query = start === -1 ? "" : target.slice(start + 1);
  if (
    query &&
    !["relayWorkspace=1", "relayRetry=1", "relayWorkspace=1&relayRetry=1"].includes(query)
  ) {
    return '<a class="retry" href="">Retry</a>';
  }
  const marker = query.startsWith("relayWorkspace=1")
    ? '<input type="hidden" name="relayWorkspace" value="1">'
    : "";
  const retry = query.endsWith("relayRetry=1")
    ? ""
    : '<input type="hidden" name="relayRetry" value="1">';
  return `<form method="get">${marker}${retry}<button class="retry">Retry</button></form>`;
}

export function offlineResponse(relayHost: string, target: string): string {
  const body = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Machine unavailable · p0code</title>
<style>
:root{color-scheme:light dark;--muted:#52525b;--primary:#244fce}
@media(prefers-color-scheme:dark){:root{--muted:#b4b4bc;--primary:#365bd6}}
body{margin:0;min-height:100dvh;display:grid;place-items:center;font:1rem/1.5 system-ui,sans-serif}
main{max-width:24rem;padding:1.5rem}
strong{color:var(--muted);letter-spacing:-.03em}
h1{margin:1rem 0 .5rem;font-size:1.5rem;line-height:1.25;letter-spacing:-.025em}
p{color:var(--muted);margin:0}
nav{display:flex;gap:1rem;align-items:center;flex-wrap:wrap;margin-top:1.5rem}
form{margin:0}
a,button{color:inherit;font:inherit;font-weight:500;text-underline-offset:.2em;padding:.625rem 0}
.retry{display:inline-block;background:var(--primary);color:white;padding-inline:1.25rem;border:0;border-radius:.5rem;text-decoration:none;cursor:pointer}
:focus-visible{outline:2px solid CanvasText;outline-offset:4px}
</style>
<main>
<strong>p0code</strong>
<h1>Machine unavailable</h1>
<p>This machine may be offline. Check that p0code is running and connected to the relay, then try again.</p>
<nav>${retryControl(target)}<a href="https://${relayHost}/portal" rel="noreferrer">Choose another machine</a></nav>
</main>
</html>`;
  // Reverse proxies commonly replace 5xx bodies with their own error pages.
  return [
    "HTTP/1.1 200 OK",
    "Connection: close",
    "X-P0code-Relay: proxy",
    "Content-Type: text/html; charset=utf-8",
    "Cache-Control: no-store",
    "Referrer-Policy: no-referrer",
    "X-Robots-Tag: noindex, nofollow",
    "X-Content-Type-Options: nosniff",
    "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "",
    body,
  ].join("\r\n");
}
