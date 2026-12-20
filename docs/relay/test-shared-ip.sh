#!/usr/bin/env bash
# Exercise both routes on a disposable Docker network using distinct TLS identities.
set -euo pipefail
cd "$(dirname "$0")"
project=p0-routing-$$
export RELAY_HOST=relay.test RELAY_IP=relay PROXY_IP=existing EDGE_HTTP_PORT=127.0.0.1:0 EDGE_TLS_PORT=127.0.0.1:0
compose() { docker compose -p "$project" -f shared-ip.yml "$@"; }
cleanup() {
  docker rm -f "$project-relay" "$project-existing" >/dev/null 2>&1 || true
  compose down
}
trap cleanup EXIT
compose create
for host in relay existing; do
  docker run -d --network "${project}_default" --network-alias "$host" --name "$project-$host" \
    -e NAME="$host" node:24-bookworm sh -ec '
      openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$NAME" -keyout key -out cert 2>/dev/null
      node <<NODE
        const fs = require("fs");
        const reply = (req,res) => res.end(process.env.NAME + req.url);
        require("http").createServer(reply).listen(80);
        require("https").createServer({key:fs.readFileSync("key"),cert:fs.readFileSync("cert")},reply).listen(443);
NODE
    '
done
compose start
http=$(compose port router 8080)
tls=$(compose port router 8443)
check() {
  local host=$1 expected=$2
  local path=/.well-known/acme-challenge/sample
  [[ $(curl --noproxy '*' -fsS --retry 6 --retry-connrefused -H "Host: $host" "http://$http$path") == "$expected$path" ]]
  [[ $(curl --noproxy '*' -kfsS --retry 6 --retry-connrefused --connect-to "$host:443:$tls" "https://$host/healthz") == "$expected/healthz" ]]
}
check relay.test relay
check box.relay.test relay
check port.box.relay.test relay
check unrelated.test existing
check unrelatedrelay.test existing
echo "Shared IP routing passed"
