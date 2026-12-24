#!/usr/bin/env bash
# Smoke-test the standalone file with no public listeners or ACME traffic.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
project="relay-smoke-$$"
export RELAY_HOST=relay.test RELAY_CERT=/fixtures/cert.pem RELAY_KEY=/fixtures/key.pem
export RELAY_IMAGE=p0code-relay RELAY_VERSION="$project"
compose() { docker compose -p "$project" -f docs/relay/docker-compose.yml -f "$tmp/test.yml" "$@"; }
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
    ports: !reset []
    volumes:
      - "$tmp:/fixtures:ro"
YAML
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=relay.test \
  -addext subjectAltName=DNS:relay.test -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null
compose up -d --build --pull never --wait --wait-timeout 65
admin() { compose exec -T relay node apps/relay/src/cli.ts "$@"; }
[[ $(admin user list) == '[]' ]]
P0_RELAY_USER_PASSWORD=$(openssl rand -hex 20) compose exec -T -e P0_RELAY_USER_PASSWORD relay node apps/relay/src/cli.ts user add smoke
compose up -d --force-recreate --pull never --wait --wait-timeout 65
admin user list | grep -q smoke
