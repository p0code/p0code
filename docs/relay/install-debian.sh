#!/usr/bin/env bash
# Installs the p0code relay on Debian (12 or newer) as a systemd service, or updates it in place
# when run again. Works in a Proxmox container (docs/relay/proxmox.sh runs it for you) or any
# Debian VM or server:
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install-debian.sh)"
#
# Settings come from the environment, or prompts on a terminal:
#   RELAY_HOST              the relay's hostname; RELAY_HOST and *.RELAY_HOST must point here (first install)
#   RELAY_BEHIND_PROXY      1 to run behind an existing TLS-terminating HTTP reverse proxy (NPM/Caddy/Traefik)
#   RELAY_HTTP_PORT         HTTP port (default: 80, or 8080 when RELAY_BEHIND_PROXY=1)
#   RELAY_TRUSTED_PROXIES   optional comma-separated reverse proxy IPs/CIDRs
#   RELAY_ACME_EMAIL        ACME contact for the relay's certificate (optional, E2E mode)
#   RELAY_DEPLOY_SERVERS    optional comma-separated HTTPS p0server origins
#   RELAY_ADMIN_USER        create this relay account after installing (optional)
#   P0_RELAY_USER_PASSWORD  its password, for unattended installs (otherwise prompted)
#   P0CODE_REF              branch or tag to install (default: main)
#   RELAY_APP_UPDATES       1 to let a relay operator install releases from p0code, 0 to turn that
#                           off again. Needs P0CODE_REF to be a release tag such as v1.2.3.
# Setup notes: docs/operations/02_relay-setup.md
set -euo pipefail
export LC_ALL=C.UTF-8

REPO="${P0CODE_REPO:-https://github.com/p0code/p0code}"
REF="${P0CODE_REF:-main}"
RAW="${P0CODE_RAW:-https://raw.githubusercontent.com/p0code/p0code/$REF}"
NODE_MAJOR=26
PNPM_VERSION=12.26.0
APP=/opt/p0code-relay
DATA=/var/lib/p0code-relay
ENV_FILE=/etc/p0code-relay.env
SERVICE=p0code-relay
RELAY_USER=p0relay
UPDATER=p0code-relay-update
UPDATER_STATUS=/var/lib/p0code-relay-updater

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}
ask() { # ask VAR "Question" [default]
  local value=""
  if [ -t 0 ]; then
    read -r -p "$2${3:+ [$3]}: " value
  fi
  printf -v "$1" '%s' "${value:-${3:-}}"
}
normalize_host() {
  local h=$1
  h=${h#https://}
  h=${h#http://}
  h=${h#HTTPS://}
  h=${h#HTTP://}
  h=${h%/}
  h=${h%.}
  printf '%s' "$h" | tr '[:upper:]' '[:lower:]'
}
validate_deploy_servers() {
  local raw=$1 entry cleaned=""
  [ -n "$raw" ] || { printf ''; return 0; }
  local IFS=,
  for entry in $raw; do
    entry="$(printf '%s' "$entry" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    [ -n "$entry" ] || continue
    [[ "$entry" =~ ^[Hh][Tt][Tt][Pp][Ss]://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] ||
      die "Invalid deploy server origin ($entry). Use comma-separated bare HTTPS origins."
    entry="$(printf '%s' "${entry%/}" | tr '[:upper:]' '[:lower:]')"
    cleaned="${cleaned:+${cleaned},}${entry}"
  done
  printf '%s' "$cleaned"
}

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo)."
[ -r /etc/os-release ] && . /etc/os-release
[ "${ID:-}" = debian ] || say "This is ${PRETTY_NAME:-not Debian}; continuing, but only Debian is tested."
command -v systemctl >/dev/null || die "systemd is required."

release=""
if [ "$REPO" = https://github.com/p0code/p0code ] &&
  [[ "$REF" =~ ^v([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?)$ ]]; then
  release="${BASH_REMATCH[1]}"
fi
case "${RELAY_APP_UPDATES:-}" in
  "" | 0) ;;
  1) [ -n "$release" ] || die "Updates from p0code need an official release. Set P0CODE_REF to a release tag such as v1.2.3." ;;
  *) die "RELAY_APP_UPDATES must be 1 or 0." ;;
esac

if [ -n "${RELAY_ADMIN_USER:-}" ]; then
  [[ "$RELAY_ADMIN_USER" =~ ^[a-z0-9][a-z0-9_.-]{2,31}$ ]] ||
    die "RELAY_ADMIN_USER must be 3-32 lowercase letters, digits, dots, dashes, or underscores."
fi

say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl git xz-utils libatomic1 >/dev/null

install_node() {
  local arch
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "Unsupported CPU $(uname -m)." ;;
  esac
  local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  local sums file version
  sums="$(curl -fsSL "$base/SHASUMS256.txt")"
  file="$(awk -v a="linux-${arch}.tar.xz" '$2 ~ a"$" {print $2}' <<<"$sums")"
  [ -n "$file" ] || die "No Node ${NODE_MAJOR} build for linux-${arch}."
  version="${file#node-}"
  version="${version%%-linux*}"
  if [ "$(/usr/local/bin/node --version 2>/dev/null)" = "$version" ]; then
    return
  fi
  say "Installing Node ${version}"
  local tmp
  tmp="$(mktemp -d)"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" <<<"$sums" | sha256sum -c --quiet -) || die "Node download failed its checksum."
  rm -rf "/opt/node-${version}"
  mkdir -p "/opt/node-${version}"
  tar -xJf "$tmp/$file" -C "/opt/node-${version}" --strip-components=1
  ln -sfn "/opt/node-${version}" /opt/node
  ln -sf /opt/node/bin/node /usr/local/bin/node
  rm -rf "$tmp"
}
install_node
/usr/local/bin/node --version || die "Node could not start. Check its shared libraries with ldd /usr/local/bin/node."

if [ ! -f "$ENV_FILE" ]; then
  [ -n "${RELAY_HOST:-}" ] || ask RELAY_HOST "Relay hostname"
  [ -n "${RELAY_HOST:-}" ] || die "Set RELAY_HOST to the relay's hostname."
  RELAY_HOST="$(normalize_host "$RELAY_HOST")"
  [[ "$RELAY_HOST" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
    die "Invalid relay hostname ($RELAY_HOST)."
  case "$RELAY_HOST" in
    example.com | *.example.com | example.net | *.example.net | example.org | *.example.org)
      die "RELAY_HOST is still the documentation placeholder ($RELAY_HOST). Use a domain you own."
      ;;
  esac
  behind_proxy=0
  if [[ "${RELAY_BEHIND_PROXY:-}" =~ ^(1|true|yes|on|TRUE|YES|ON)$ ]]; then
    behind_proxy=1
  fi
  if [ "$behind_proxy" -eq 0 ] && [ -z "${RELAY_ACME_EMAIL+set}" ]; then
    ask RELAY_ACME_EMAIL "ACME email for its certificate (optional)"
  fi
  [[ "${RELAY_ACME_EMAIL:-}" =~ ^[a-zA-Z0-9_.+@%-]*$ ]] || die "Invalid certificate email."
  clean_deploy="$(validate_deploy_servers "${RELAY_DEPLOY_SERVERS:-}")"
  http_port="${RELAY_HTTP_PORT:-}"
  if [ "$behind_proxy" -eq 1 ] && [ -z "$http_port" ]; then
    http_port=8080
  fi
  say "Writing $ENV_FILE"
  umask 077
  cat >"$ENV_FILE" <<EOF
# p0code relay settings. Restart after changes: systemctl restart $SERVICE
# All options: docs/operations/02_relay-setup.md
RELAY_HOST=$RELAY_HOST
RELAY_DEPLOY_SERVERS=$clean_deploy
RELAY_ACME_EMAIL=${RELAY_ACME_EMAIL:-}
RELAY_STATE=$DATA/state.sqlite
RELAY_CERT_DIR=$DATA/certs
EOF
  if [ "$behind_proxy" -eq 1 ]; then
    cat >>"$ENV_FILE" <<EOF
RELAY_BEHIND_PROXY=1
RELAY_HTTP_PORT=$http_port
${RELAY_TRUSTED_PROXIES:+RELAY_TRUSTED_PROXIES=$RELAY_TRUSTED_PROXIES}
EOF
  else
    cat >>"$ENV_FILE" <<EOF
# Behind an HTTP reverse proxy (NPM / NPMplus / Caddy / Traefik):
# RELAY_BEHIND_PROXY=1
# RELAY_HTTP_PORT=8080
# RELAY_TRUSTED_PROXIES=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
EOF
  fi
  cat >>"$ENV_FILE" <<EOF
# Public tunnels (<name>-<slug> hostnames), off unless 1:
# RELAY_PUBLIC_HOSTS=1
# RELAY_PUBLIC_DOMAIN=usercontent.example
# Let visitors create their own account:
# RELAY_ALLOW_SIGNUP=1
# Take client addresses from a router that sends PROXY protocol v2:
# RELAY_PROXY_PROTOCOL_FROM=192.168.1.23
EOF
  umask 022
fi

# shellcheck source=/dev/null
. "$ENV_FILE"

id "$RELAY_USER" >/dev/null 2>&1 ||
  useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin "$RELAY_USER"
install -d -o "$RELAY_USER" -g "$RELAY_USER" -m 700 "$DATA"

say "Fetching the relay from $REPO ($REF)"
work="$(mktemp -d)"
swapped=false
# Until the new relay is up, leaving for any reason puts the previous one back.
finish() {
  local status=$?
  trap - EXIT
  rm -rf "$work"
  if [ "$swapped" = true ] && [ -d "${APP}.prev" ]; then
    say "Restoring the previous relay"
    systemctl stop "$SERVICE" 2>/dev/null || true
    rm -rf "$APP"
    mv "${APP}.prev" "$APP"
    systemctl reset-failed "$SERVICE" 2>/dev/null || true
    systemctl start "$SERVICE" || true
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 143' TERM INT
git clone -q --depth 1 --branch "$REF" --filter=blob:none --sparse "$REPO" "$work/src"
git -C "$work/src" sparse-checkout set apps/relay packages/relay-tunnel docs/relay
revision="$(git -C "$work/src" rev-parse --short HEAD)"

# Same trimmed workspace as apps/relay/Dockerfile: only the relay and its tunnel package.
build="$work/app"
mkdir -p "$build/apps" "$build/packages"
cp -R "$work/src/apps/relay" "$build/apps/relay"
cp -R "$work/src/packages/relay-tunnel" "$build/packages/relay-tunnel"
cp "$work/src/pnpm-workspace.yaml" "$work/catalog.yaml"
(cd "$build" && /usr/local/bin/node --input-type=module -e '
import fs from "node:fs";
const catalog = fs.readFileSync(process.argv[1], "utf8");
const pin = (name) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const match = catalog.match(new RegExp(`^\\s+"?${escaped}"?:\\s*"?([^"\\s]+)`, "m"));
  if (!match) throw new Error(`No catalog version for ${name}`);
  return match[1];
};
for (const file of ["packages/relay-tunnel/package.json", "apps/relay/package.json"]) {
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  delete json.devDependencies;
  for (const [name, range] of Object.entries(json.dependencies ?? {})) {
    if (range === "catalog:") json.dependencies[name] = pin(name);
  }
  fs.writeFileSync(file, JSON.stringify(json));
}
' "$work/catalog.yaml")
printf 'packages:\n  - apps/relay\n  - packages/relay-tunnel\n' >"$build/pnpm-workspace.yaml"
echo "$revision" >"$build/REVISION"
echo "$release" >"$build/VERSION"
cp "$work/src/docs/relay/install-debian.sh" "$build/install-debian.sh"
if [ "${RELAY_APP_UPDATES:-}" = 1 ] && [ ! -f "$build/apps/relay/src/updaterCli.ts" ]; then
  die "$REF is too old for updates from p0code. Choose a newer release."
fi
say "Installing dependencies"
(cd "$build" && PATH="/opt/node/bin:$PATH" NPM_CONFIG_UPDATE_NOTIFIER=false /opt/node/bin/npx -y "pnpm@$PNPM_VERSION" install --prod --ignore-scripts --no-frozen-lockfile --silent)
chown -R root:root "$build"
chmod -R go-w "$build"

cat >"/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=p0code relay
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=1h
StartLimitBurst=4

[Service]
User=$RELAY_USER
Group=$RELAY_USER
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP
ExecStart=/usr/local/bin/node apps/relay/src/cli.ts serve
ExecReload=/bin/kill -HUP \$MAINPID
Restart=always
RestartSec=10
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF

# Admin CLI wrappers (p0relay and legacy hhh-relay alias) against the service's state.
cat >/usr/local/bin/p0relay <<EOF
#!/bin/sh
set -a
. $ENV_FILE
set +a
cd $APP
exec runuser -u $RELAY_USER -- /usr/local/bin/node apps/relay/src/cli.ts "\$@"
EOF
chmod 755 /usr/local/bin/p0relay
ln -sf /usr/local/bin/p0relay /usr/local/bin/hhh-relay

cat >/usr/local/bin/p0code-relay-update <<EOF
#!/bin/sh
# Fetches the latest installer and reinstalls the relay; settings and accounts are kept.
ref="\${P0CODE_REF:-$REF}"
repo="\${P0CODE_REPO:-$REPO}"
raw="\${P0CODE_RAW:-https://raw.githubusercontent.com/p0code/p0code/\$ref}"
exec env P0CODE_REF="\$ref" P0CODE_REPO="\$repo" P0CODE_RAW="\$raw" bash -c "\$(curl -fsSL "\$raw/docs/relay/install-debian.sh")"
EOF
chmod 755 /usr/local/bin/p0code-relay-update

if [ "${RELAY_APP_UPDATES:-}" = 1 ]; then
  install -d -o root -g root -m 755 "$UPDATER_STATUS"
  cat >"/etc/systemd/system/$UPDATER.path" <<EOF
[Unit]
Description=Watch for a p0code relay update request

[Path]
PathExists=$DATA/update-request.json

[Install]
WantedBy=multi-user.target
EOF
  cat >"/etc/systemd/system/$UPDATER.service" <<EOF
[Unit]
Description=Install an official p0code relay release
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/node $APP/apps/relay/src/updaterCli.ts apply
ExecStopPost=/usr/local/bin/node $APP/apps/relay/src/updaterCli.ts finish
TimeoutStartSec=10min
TimeoutStopSec=2min
UMask=0022
PrivateTmp=true
ProtectHome=true
EOF
elif [ "${RELAY_APP_UPDATES:-}" = 0 ]; then
  systemctl disable --now "$UPDATER.path" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UPDATER.path" "/etc/systemd/system/$UPDATER.service"
fi

systemctl daemon-reload
if [ "${RELAY_APP_UPDATES:-}" = 1 ]; then
  systemctl enable --now "$UPDATER.path" >/dev/null 2>&1 || die "Could not start $UPDATER.path."
fi
systemctl stop "$SERVICE" 2>/dev/null || true
rm -rf "${APP}.new" "${APP}.prev"
mv "$build" "${APP}.new"
if [ -d "$APP" ]; then
  mv "$APP" "${APP}.prev"
  swapped=true
fi
mv "${APP}.new" "$APP" || die "Failed to install new relay into $APP."

systemctl enable "$SERVICE" >/dev/null 2>&1
say "Starting the relay ($revision)"
since="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl reset-failed "$SERVICE" 2>/dev/null || true
systemctl start "$SERVICE"

listening=false
for _ in $(seq 15); do
  if grep -Eq "(\[relay\] listening on|hhh-relay serving)" <<<"$(journalctl -u "$SERVICE" --since "$since" -o cat 2>/dev/null)"; then
    listening=true
    break
  fi
  systemctl is-failed --quiet "$SERVICE" && break
  sleep 1
done

if [ "$listening" != true ]; then
  journalctl -u "$SERVICE" --since "$since" -o cat -n 20 --no-pager >&2 || true
  die "The relay failed to start. Check journalctl -u $SERVICE."
fi
swapped=false
rm -rf "${APP}.prev"

if [ -n "${RELAY_ADMIN_USER:-}" ]; then
  if grep -q "\"$RELAY_ADMIN_USER\"" <<<"$(p0relay user list 2>/dev/null)"; then
    say "Relay account $RELAY_ADMIN_USER already exists"
  else
    say "Creating relay account $RELAY_ADMIN_USER"
    p0relay user add "$RELAY_ADMIN_USER"
  fi
fi

addresses="$(hostname -I 2>/dev/null | xargs || true)"
echo
say "p0code relay $revision is running"
cat <<EOF
  Settings:  $ENV_FILE   (systemctl restart $SERVICE after changes)
  Logs:      journalctl -u $SERVICE -f
  Doctor:    p0relay doctor
  Update:    p0code-relay-update
  Link:      p0relay connect   (one machine, valid for one hour, keep private)
  Accounts:  p0relay user add <name>   ·   p0relay enroll   ·   p0relay ls
EOF
if [[ "${RELAY_BEHIND_PROXY:-}" =~ ^(1|true|yes|on|TRUE|YES|ON)$ ]]; then
  cat <<EOF

Next steps (behind-proxy mode):
  1. Point DNS for $RELAY_HOST and *.$RELAY_HOST at your reverse proxy.
  2. In your reverse proxy (NPM / NPMplus / Caddy / Traefik), add a Proxy Host for BOTH
     $RELAY_HOST and *.$RELAY_HOST → http://${addresses%% *}:${RELAY_HTTP_PORT:-8080}
     with WebSockets Support and Force SSL enabled. Attach a certificate for both names.
     Keep the HTTP port private and accessible only to the proxy.
  3. Verify with: p0relay doctor
  4. Paste the link from p0relay connect into Settings → Sharing & access → Self-hosted relay.
EOF
else
  cat <<EOF

Next steps (direct E2E mode):
  1. DNS: point A records for $RELAY_HOST and *.$RELAY_HOST at your public IP.
  2. Router: forward TCP 80 and 443 to this machine (${addresses:-its LAN address}).
  3. Once forwarding is active, retry ACME immediately and verify:
     systemctl reload $SERVICE && p0relay doctor
  4. Paste the link from p0relay connect into Settings → Sharing & access → Self-hosted relay.
EOF
fi
