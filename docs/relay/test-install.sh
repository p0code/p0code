#!/usr/bin/env bash
# Run the real installer with local downloads and stop before pulling or starting services.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export RELAY_SOURCE_DIR="$PWD" RELAY_INSTALL_DIR="$tmp/install"
export RELAY_HOST=relay.test RELAY_DEPLOY_SERVERS=https://panel.test PROXY_IP=proxy
export EDGE_HTTP_PORT=29080 EDGE_TLS_PORT=29443
mkdir "$tmp/bin"
cat >"$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
case "$*" in
  "compose version --short") echo "${TEST_VERSION:-2.23.1}" ;;
  "compose version"|"info") ;;
  "info --format "*) echo linux ;;
  *"config -q") echo configured; exit 42 ;;
  *) exit 1 ;;
esac
SH
cat >"$tmp/bin/curl" <<'SH'
#!/usr/bin/env bash
cp "$RELAY_SOURCE_DIR/${4##*/}" "$6"
SH
chmod +x "$tmp/bin/"*
install_fixture() {
  PATH="$tmp/bin:$PATH" bash install.sh >"$tmp/output" 2>&1 && return 1
  grep -q "$1" "$tmp/output" || { cat "$tmp/output"; exit 1; }
}
TEST_VERSION=2.22.0 install_fixture '2.23.1 or newer'
test ! -e "$RELAY_INSTALL_DIR/.env"
EDGE_TLS_PORT=29080 install_fixture 'different HTTP'
test ! -e "$RELAY_INSTALL_DIR/.env"
PROXY_IP=10.99.15 install_fixture 'not a complete IPv4'
test ! -e "$RELAY_INSTALL_DIR/.env"
install_fixture configured
unset EDGE_HTTP_PORT EDGE_TLS_PORT PROXY_IP
sed -i.bak 's/^PROXY_IP=.*/PROXY_IP=10.99.15/' "$RELAY_INSTALL_DIR/.env"
install_fixture 'Correct PROXY_IP'
mv "$RELAY_INSTALL_DIR/.env.bak" "$RELAY_INSTALL_DIR/.env"
install_fixture configured
cd "$RELAY_INSTALL_DIR"
grep -qx EDGE_HTTP_PORT=29080 .env
grep -qx EDGE_TLS_PORT=29443 .env
! grep -q '^name:' docker-compose.override.yml
docker compose config --format json | node -e '
const config = JSON.parse(require("fs").readFileSync(0,"utf8"));
if (config.name !== "p0code-relay" || config.services.router.ports.map(p => p.published).join() !== "29080,29443") process.exit(1);'

# Behind-proxy mode writes RELAY_BEHIND_PROXY=1 without the HAProxy router override.
cd "$RELAY_SOURCE_DIR"
export RELAY_INSTALL_DIR="$tmp/behind-proxy" RELAY_BEHIND_PROXY=1 RELAY_PROXY_PORT=29081
unset PROXY_IP EDGE_HTTP_PORT EDGE_TLS_PORT
install_fixture configured
cd "$RELAY_INSTALL_DIR"
grep -qx RELAY_BEHIND_PROXY=1 .env
grep -qx RELAY_HTTP_BIND=29081 .env
grep -qx RELAY_TLS_BIND=127.0.0.1:0 .env
test ! -e docker-compose.override.yml
