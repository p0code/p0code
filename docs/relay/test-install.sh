#!/usr/bin/env bash
# Test install.sh across all four modes plus syntax-check all installer scripts.
set -euo pipefail
cd "$(dirname "$0")"
for script in install.sh install-debian.sh proxmox.sh compose-updater.sh; do bash -n "$script"; done

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export RELAY_SOURCE_DIR="$PWD" RELAY_NONINTERACTIVE=1
mkdir "$tmp/bin"
cat >"$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
case "$*" in
  "compose version --short") echo "${TEST_VERSION:-2.23.1}" ;;
  "compose version"|"info") ;;
  "info --format "*) echo linux ;;
  *"config -q")
    if [[ "${TEST_SUCCESS:-}" == 1 ]]; then
      [[ -z "${RELAY_BEHIND_PROXY:-}" && -z "${COMPOSE_PROFILES:-}" ]] || exit 2
      exit 0
    fi
    echo configured; exit 42 ;;
  *"pull relay")
    [[ "${TEST_PULL_FAIL:-}" != 1 ]] || { echo 'error from registry: unauthorized' >&2; exit 1; } ;;
  "build "*)
    src=${!#}
    echo "$*" >>"$TEST_LOG/build"
    [[ -f "$src/apps/relay/Dockerfile" && -f "$src/apps/relay/Dockerfile.dockerignore" && ! -e "$src/.repos" && ! -e "$src/apps/web" ]] || exit 1
    exit "${TEST_BUILD_STATUS:-0}" ;;
  *"up -d --pull never --no-build"|*"-- healthcheck") exit 0 ;;
  *"-- doctor") echo "Checked wildcard routing"; exit "${TEST_DOCTOR_STATUS:-0}" ;;
  *"-- connect") touch "$RELAY_INSTALL_DIR/connect-called"; echo 'https://relay.test/#enroll=private' ;;
  *"-- user list") echo '[{"username":"admin"}]' ;;
  *"port relay 80") echo "0.0.0.0:29081" ;;
  *) exit 1 ;;
esac
SH
cat >"$tmp/bin/curl" <<'SH'
#!/usr/bin/env bash
# Handle: curl [options] <url> -o <out>
args=$*
out="" url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    http*://*) url=$1; shift ;;
    *) shift ;;
  esac
done
if [[ "$url" == */healthz ]]; then
  [[ "${TEST_PUBLIC_HEALTH:-}" == 1 ]] || exit 22
  printf 'HTTP/2 200\r\nX-P0code-Relay: health\r\n\r\nok\n'
  exit 0
fi
if [[ "$url" == https://codeload.github.com/* ]]; then
  echo "$args" >>"$TEST_LOG/curl"
  # TEST_CURL lists one "exit:http" result per attempt; later attempts succeed.
  read -ra results <<<"${TEST_CURL:-}"
  n=$(wc -l <"$TEST_LOG/curl")
  result=${results[$((n - 1))]:-0:200}
  printf '%s' "${result#*:}"
  if [[ "${result%:*}" != 0 ]]; then
    echo "curl: (${result%:*}) fixture failure" >&2
    exit "${result%:*}"
  fi
  cp "$TEST_LOG/source.tar.gz" "$out"
  exit 0
fi
cp "$RELAY_SOURCE_DIR/${url##*/}" "$out"
printf 200
SH
chmod +x "$tmp/bin/"*

install_fixture() {
  PATH="$tmp/bin:$PATH" bash install.sh >"$tmp/output" 2>&1 && return 1
  grep -q "$1" "$tmp/output" || { cat "$tmp/output"; exit 1; }
}

# 1. Shared-IP validation and config generation
export RELAY_INSTALL_DIR="$tmp/shared"
export RELAY_HOST="HTTPS://Relay.Test./"
export RELAY_DEPLOY_SERVERS="https://panel.test/, https://build.test:8443"
export PROXY_IP=proxy EDGE_HTTP_PORT=29080 EDGE_TLS_PORT=29443

TEST_VERSION=2.22.0 install_fixture '2.23.1 or newer'
test ! -e "$RELAY_INSTALL_DIR/.env"
EDGE_TLS_PORT=29080 install_fixture 'different HTTP'
test ! -e "$RELAY_INSTALL_DIR/.env"
PROXY_IP=10.99.15 install_fixture 'not a full IPv4'
test ! -e "$RELAY_INSTALL_DIR/.env"
RELAY_DEPLOY_SERVERS="https://panel.test/secret" install_fixture 'bare HTTPS origins'
test ! -e "$RELAY_INSTALL_DIR/.env"

install_fixture configured
unset EDGE_HTTP_PORT EDGE_TLS_PORT PROXY_IP

# Re-run catches corrupted PROXY_IP in .env
sed -i.bak 's/^PROXY_IP=.*/PROXY_IP=10.99.15/' "$RELAY_INSTALL_DIR/.env"
install_fixture 'Fix PROXY_IP'
mv "$RELAY_INSTALL_DIR/.env.bak" "$RELAY_INSTALL_DIR/.env"
install_fixture configured

(
  cd "$RELAY_INSTALL_DIR"
  grep -qx 'RELAY_HOST=relay.test' .env
  grep -qx 'RELAY_DEPLOY_SERVERS=https://panel.test,https://build.test:8443' .env
  grep -qx 'EDGE_HTTP_PORT=29080' .env
  grep -qx 'EDGE_TLS_PORT=29443' .env
  grep -qx 'COMPOSE_PROFILES=shared-ip' .env
  test -f docker-compose.yaml
  test ! -e docker-compose.override.yml
  docker compose config --format json | node -e '
    const config = JSON.parse(require("fs").readFileSync(0, "utf8"));
    if (config.name !== "p0code-relay") process.exit(1);
    if (config.services.router.ports.map(p => p.published).join() !== "29080,29443") process.exit(1);
  '
)

# 2. Reverse-proxy mode (behind NPM / NPMplus / Caddy / Traefik)
export RELAY_INSTALL_DIR="$tmp/behind-proxy"
export RELAY_HOST=relay.test RELAY_BEHIND_PROXY=1 RELAY_PROXY_PORT=29081
unset RELAY_DEPLOY_SERVERS RELAY_MODE
# Minimal Linux hosts may lack working ss and have a BusyBox lsof that
# ignores TCP filters and succeeds while listing unrelated files.
cat >"$tmp/bin/ss" <<'SH'
#!/usr/bin/env bash
exit 1
SH
cat >"$tmp/bin/lsof" <<'SH'
#!/usr/bin/env bash
echo '1 /bin/busybox /dev/null'
if [[ "${TEST_LISTENER:-}" == 1 ]]; then
  printf 'p42\nf3\nn[::]:29081\n'
fi
SH
chmod +x "$tmp/bin/ss" "$tmp/bin/lsof"
TEST_LISTENER=1 install_fixture 'Port 29081 is already in use'
test ! -e "$RELAY_INSTALL_DIR/.env"
install_fixture configured
rm "$tmp/bin/ss" "$tmp/bin/lsof"
(
  cd "$RELAY_INSTALL_DIR"
  grep -qx 'RELAY_BEHIND_PROXY=1' .env
  grep -qx 'RELAY_HTTP_BIND=29081' .env
  grep -qx 'RELAY_TLS_BIND=127.0.0.1:0' .env
  ! grep -q '^COMPOSE_PROFILES=' .env
  test ! -e docker-compose.override.yml
  test "$(docker compose config --services)" = relay
)

# Rerunning a successful installation preserves local edits, uses the saved
# reverse proxy settings and cleans its temporary directory after main returns.
echo '# keep me' >>"$RELAY_INSTALL_DIR/docker-compose.yaml"
mkdir "$tmp/cleanup"
PATH="$tmp/bin:$PATH" TMPDIR="$tmp/cleanup" TEST_SUCCESS=1 RELAY_BEHIND_PROXY=0 COMPOSE_PROFILES=shared-ip bash install.sh >"$tmp/output"
grep -q 'behind-proxy mode' "$tmp/output"
grep -q 'Not reachable yet' "$tmp/output"
grep -q 'p0relay connect' "$tmp/output"
PATH="$tmp/bin:$PATH" TEST_SUCCESS=1 TEST_PUBLIC_HEALTH=1 TEST_DOCTOR_STATUS=1 bash install.sh >"$tmp/output"
grep -q 'Check the failed items' "$tmp/output"
PATH="$tmp/bin:$PATH" TEST_SUCCESS=1 TEST_PUBLIC_HEALTH=1 bash install.sh >"$tmp/output"
grep -q 'Verified: https://relay.test/healthz' "$tmp/output"
grep -q 'Checked wildcard routing' "$tmp/output"
test ! -e "$RELAY_INSTALL_DIR/connect-called"
grep -qx '# keep me' "$RELAY_INSTALL_DIR/docker-compose.yaml"
test -z "$(ls -A "$tmp/cleanup")"

# Source build after a failed pull: visible stages, a trimmed tree, retries and real errors.
export TEST_LOG="$tmp/log"
mkdir -p "$TEST_LOG" "$tmp/tree/p0code-x/"{.repos/big,apps/relay,apps/web}
touch "$tmp/tree/p0code-x/"{.repos/big/file,apps/relay/Dockerfile,apps/relay/Dockerfile.dockerignore,apps/web/file}
tar -C "$tmp/tree" -czf "$TEST_LOG/source.tar.gz" p0code-x
printf '#!/bin/sh\n' >"$tmp/bin/sleep"
chmod +x "$tmp/bin/sleep"
source_install() { # source_install EXPECTED_STATUS EXPECTED_ATTEMPTS; piped like curl | bash
  local status=0
  rm -f "$TEST_LOG/curl" "$TEST_LOG/build"
  PATH="$tmp/bin:$PATH" TMPDIR="$tmp/cleanup" TEST_SUCCESS=1 bash <install.sh >"$tmp/output" 2>&1 || status=$?
  [[ "$status" == "$1" && $(wc -l <"$TEST_LOG/curl") -eq "$2" && -z "$(ls -A "$tmp/cleanup")" ]] ||
    { cat "$tmp/output"; exit 1; }
}
TEST_PULL_FAIL=1 source_install 0 1
for text in unauthorized 'Could not pull' '\[1/3\] Downloading' '\[2/3\] Unpacking' '\[3/3\] Building' 'behind-proxy mode'; do
  grep -q "$text" "$tmp/output"
done
grep -q -- '--speed-time' "$TEST_LOG/curl"
! grep -Eq -- '(^| )-[a-zA-Z]*s|--silent' "$TEST_LOG/curl" || exit 1
grep -q '/tar.gz/main ' "$TEST_LOG/curl"
cp "$RELAY_INSTALL_DIR/.env" "$tmp/original-env"
echo 'RELAY_VERSION=v1.2.3-nightly.20261227.69' >> "$RELAY_INSTALL_DIR/.env"
TEST_PULL_FAIL=1 source_install 0 1
grep -Fq '/tar.gz/v1.2.3-nightly.20261227.69 ' "$TEST_LOG/curl"
grep -Fq -- '--build-arg RELAY_RELEASE=1.2.3-nightly.20261227.69 ' "$TEST_LOG/build"
mv "$tmp/original-env" "$RELAY_INSTALL_DIR/.env"
P0CODE_REF=v9.9.9 TEST_CURL="28:200 18:200" source_install 0 3
grep -q '/tar.gz/v9.9.9 ' "$TEST_LOG/curl"
grep -q 'Retrying (3/3)' "$tmp/output"
grep -q 'curl: (28)' "$tmp/output"
P0CODE_REF=missing TEST_CURL="22:404" source_install 1 1
grep -q 'HTTP 404' "$tmp/output"
P0CODE_RAW=https://user:secret@mirror.test RELAY_BUILD_FROM_SOURCE=1 TEST_CURL="28:000 28:000 28:000" source_install 1 3
! grep -q secret "$tmp/output" || exit 1
test ! -e "$TEST_LOG/build"
RELAY_BUILD_FROM_SOURCE=1 TEST_BUILD_STATUS=1 source_install 1 1
grep -q 'image build failed' "$tmp/output"
rm "$tmp/bin/sleep"

# 3. Passthrough mode (local TCP/SNI proxy)
export RELAY_INSTALL_DIR="$tmp/passthrough"
unset RELAY_BEHIND_PROXY RELAY_PROXY_PORT
export RELAY_MODE=passthrough RELAY_PASSTHROUGH_HTTP_PORT=29082 RELAY_PASSTHROUGH_TLS_PORT=29444
install_fixture configured
(
  cd "$RELAY_INSTALL_DIR"
  grep -qx 'RELAY_HTTP_BIND=127.0.0.1:29082' .env
  grep -qx 'RELAY_TLS_BIND=127.0.0.1:29444' .env
  ! grep -q '^RELAY_BEHIND_PROXY=' .env
  test "$(docker compose config --services)" = relay
)

# 4. Direct mode (with Compose config check)
mkdir "$tmp/direct"
cp docker-compose.yaml "$tmp/direct/"
printf "RELAY_HOST=relay.test\n" >"$tmp/direct/.env"
test "$(cd "$tmp/direct" && docker compose config --services)" = relay
echo "Installer tests passed"
