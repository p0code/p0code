#!/usr/bin/env bash
# Smoke-test the standalone file with no public listeners or ACME traffic.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
# Both download and checkout users should get the same configuration template.
cmp apps/relay/.env.example docs/relay/.env.example
project="relay-smoke-$$"
export RELAY_HOST=relay.test RELAY_CERT=/fixtures/cert.pem RELAY_KEY=/fixtures/key.pem
export RELAY_IMAGE=p0code-relay RELAY_VERSION="$project"
export RELAY_HTTP_BIND=127.0.0.1:0 RELAY_TLS_BIND=127.0.0.1:0
export RELAY_IP=relay PROXY_IP=127.0.0.1 EDGE_HTTP_PORT=127.0.0.1:0 EDGE_TLS_PORT=127.0.0.1:0
sed '/^name:/d' docs/relay/shared-ip.yml >"$tmp/router.yml"
compose() { docker compose -p "$project" -f docs/relay/docker-compose.yml -f "$tmp/router.yml" -f "$tmp/test.yml" "$@"; }
cleanup() {
  compose down -v
  docker image rm "$RELAY_IMAGE:$RELAY_VERSION" >/dev/null
  rm -rf "$tmp"
}
cat >"$tmp/test.yml" <<YAML
services:
  relay:
    build:
      context: "$PWD"
    volumes:
      - "$tmp:/fixtures:ro"
YAML
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=relay.test \
  -addext subjectAltName=DNS:relay.test -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null
compose pull router
compose up -d --build --pull never --wait --wait-timeout 65
http=$(compose port router 8080)
tls=$(compose port router 8443)
[[ $http == 127.0.0.1:* && $tls == 127.0.0.1:* ]]
[[ $(curl --noproxy "*" -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" https://relay.test/healthz) == ok ]]
[[ $(curl --noproxy "*" -sS -o /dev/null -w "%{http_code}" -H "Host: relay.test" "http://$http/.well-known/acme-challenge/test") == 404 ]]
curl --noproxy "*" -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" -D - -o /dev/null https://relay.test/healthz | grep -i "^x-p0code-relay: health"
curl --noproxy "*" -sS -H "Host: probe.relay.test" -D - -o /dev/null "http://$http/.well-known/acme-challenge/test" | grep -i "^x-p0code-relay: http-01"
landing() { curl --noproxy "*" -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" -H "Accept: text/html" https://relay.test/; }
[[ $(landing) == *"user add admin"* ]]
admin() { compose exec -T relay node apps/relay/src/cli.ts "$@"; }
[[ $(admin user list) == '[]' ]]
P0_RELAY_USER_PASSWORD=$(openssl rand -hex 20) compose exec -T -e P0_RELAY_USER_PASSWORD relay node apps/relay/src/cli.ts user add smoke
compose up -d --force-recreate --pull never --wait --wait-timeout 65 relay
[[ $(curl --noproxy "*" --retry 5 --retry-all-errors -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" https://relay.test/healthz) == ok ]]
admin user list | grep -q smoke
[[ $(landing) == *"Password sign-in available"* ]]
