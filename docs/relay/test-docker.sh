#!/usr/bin/env bash
# Smoke-test the standalone Docker Compose stack (E2E + shared-ip AND behind-proxy mode).
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
# Download and checkout users must always get identical templates.
cmp apps/relay/.env.example docs/relay/.env.example
cmp apps/relay/docker-compose.yml docs/relay/docker-compose.yaml

project="relay-smoke-$$"
proxy_project="relay-proxy-smoke-$$"
export RELAY_HOST=relay.test RELAY_CERT=/fixtures/cert.pem RELAY_KEY=/fixtures/key.pem
export RELAY_IMAGE=p0code-relay RELAY_VERSION="$project"
export RELAY_HTTP_BIND=127.0.0.1:0 RELAY_TLS_BIND=127.0.0.1:0
export RELAY_IP=relay PROXY_IP=127.0.0.1 EDGE_HTTP_PORT=127.0.0.1:0 EDGE_TLS_PORT=127.0.0.1:0
export COMPOSE_PROFILES=shared-ip

compose() { docker compose -p "$project" -f docs/relay/docker-compose.yaml -f "$tmp/test.yml" "$@"; }
proxy_compose() {
  RELAY_BEHIND_PROXY=1 RELAY_CERT= RELAY_KEY= COMPOSE_PROFILES= \
    docker compose -p "$proxy_project" -f docs/relay/docker-compose.yaml "$@"
}
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  proxy_compose down -v >/dev/null 2>&1 || true
  docker image rm "$RELAY_IMAGE:$RELAY_VERSION" >/dev/null 2>&1 || true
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
[[ $(curl --noproxy "*" -sS -o /dev/null -w "%{http_code}" -H "Host: relay.test." "http://$http/.well-known/acme-challenge/test") == 404 ]]
curl --noproxy "*" -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" -D - -o /dev/null https://relay.test/healthz | grep -i "^x-p0code-relay: health"
curl --noproxy "*" -sS -H "Host: probe.relay.test" -D - -o /dev/null "http://$http/.well-known/acme-challenge/test" | grep -i "^x-p0code-relay: http-01"

landing() { curl --noproxy "*" -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" -H "Accept: text/html" https://relay.test/; }
before=$(landing)
[[ $before == *"no accounts yet"* && $before == *'href="/portal/operator"'* ]]
[[ $before != *'action="/portal/login"'* ]]

# Both p0relay, legacy hhh-relay alias, and direct cli.ts invocation work inside the container.
[[ $(compose exec -T relay p0relay user list) == '[]' ]]
[[ $(compose exec -T relay hhh-relay user list) == '[]' ]]
[[ $(compose exec -T relay node apps/relay/src/cli.ts user list) == '[]' ]]
compose exec -T relay p0relay healthcheck

P0_RELAY_USER_PASSWORD=$(openssl rand -hex 20) compose exec -T -e P0_RELAY_USER_PASSWORD relay p0relay user add smoke
compose up -d --force-recreate --pull never --wait --wait-timeout 65 relay
[[ $(curl --noproxy "*" --retry 5 --retry-all-errors -fsS --cacert "$tmp/cert.pem" --connect-to "relay.test:443:$tls" https://relay.test/healthz) == ok ]]
compose exec -T relay p0relay user list | grep -q smoke
after=$(landing)
[[ $after == *'action="/portal/login"'* && $after == *'type="password"'* ]]
[[ $after != *"no accounts yet"* ]]

# Behind-proxy mode: starts plain HTTP listener only, passes p0relay healthcheck, serves /healthz and 502 wildcard marker.
proxy_compose up -d --pull never --wait --wait-timeout 65 relay
proxy_http=$(proxy_compose port relay 80)
[[ $proxy_http == 127.0.0.1:* ]]
[[ $(curl --noproxy "*" -fsS -H "Host: relay.test" "http://$proxy_http/healthz") == ok ]]
curl --noproxy "*" -fsS -H "Host: relay.test" -D - -o /dev/null "http://$proxy_http/healthz" | grep -i "^x-p0code-relay: health"
curl --noproxy "*" -sS -H "Host: probe.relay.test" -D - -o /dev/null "http://$proxy_http/" | grep -i "^x-p0code-relay: proxy"
proxy_compose exec -T relay p0relay healthcheck

# Router refuses to start silently with an empty PROXY_IP.
if PROXY_IP= docker compose -p "${project}-bad" -f docs/relay/docker-compose.yaml --profile shared-ip run --rm router >/dev/null 2>"$tmp/router-err"; then
  echo "Expected router to fail without PROXY_IP" >&2
  exit 1
fi
grep -q "Set PROXY_IP" "$tmp/router-err"
echo "Docker smoke tests passed"
