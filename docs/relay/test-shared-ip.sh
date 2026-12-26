#!/usr/bin/env bash
# Exercise both routes on a disposable Docker network using distinct TLS identities.
set -euo pipefail
cd "$(dirname "$0")"
project=p0-routing-$$
export RELAY_HOST=relay.test RELAY_IP=relay PROXY_IP=existing EDGE_HTTP_PORT=127.0.0.1:0 EDGE_TLS_PORT=127.0.0.1:0
export PROXY_HTTP_PORT= PROXY_TLS_PORT= RELAY_PUBLIC_DOMAIN=
compose() { docker compose -p "$project" -f docker-compose.yaml --profile shared-ip "$@"; }
cleanup() {
  docker rm -f "$project-relay" "$project-existing" >/dev/null 2>&1 || true
  compose down
}
trap cleanup EXIT
compose create router
for host in relay existing; do
  docker run -d --network "${project}_default" --network-alias "$host" --name "$project-$host" \
    -e NAME="$host" node:24-bookworm sh -ec '
      openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$NAME" -keyout key -out cert 2>/dev/null
      node <<NODE
        const fs = require("fs");
        const reply = (req,res) => res.end(process.env.NAME + req.url);
        require("http").createServer(reply).listen(80);
        const tls = {key:fs.readFileSync("key"),cert:fs.readFileSync("cert")};
        require("https").createServer(tls,reply).listen(443);
        if (process.env.NAME === "existing") {
          const custom = (req,res) => res.end("custom" + req.url);
          require("http").createServer(custom).listen(9080);
          require("https").createServer(tls,custom).listen(9443);
        }
NODE
    '
done
compose start router
http=$(compose port router 8080)
tls=$(compose port router 8443)
check() {
  local host=$1 expected=$2
  local path=/.well-known/acme-challenge/sample
  [[ $(curl --noproxy '*' -fsS --retry 5 --retry-all-errors --retry-delay 1 -H "Host: $host" "http://$http$path") == "$expected$path" ]]
  [[ $(curl --noproxy '*' -kfsS --retry 5 --retry-all-errors --retry-delay 1 --connect-to "$host:443:$tls" "https://$host/healthz") == "$expected/healthz" ]]
}
check relay.test relay
check relay.test. relay
check box.relay.test relay
check port.box.relay.test relay
check unrelated.test existing
check unrelatedrelay.test existing
check page.public.test existing

# A different response on the alternate ports catches accidental use of 80/443.
export PROXY_HTTP_PORT=9080 PROXY_TLS_PORT=9443 RELAY_PUBLIC_DOMAIN=public.test
compose up -d --force-recreate router
http=$(compose port router 8080)
tls=$(compose port router 8443)
check relay.test relay
check relay.test. relay
check box.relay.test relay
check page.public.test relay
check public.test custom
check unrelatedpublic.test custom
check unrelated.test custom
echo "Shared IP routing passed"
