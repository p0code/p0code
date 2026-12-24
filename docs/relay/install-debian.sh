#!/usr/bin/env bash
# Installs the p0code relay on Debian (12 or newer) as a systemd service, or updates it in place
# when run again. Works in a Proxmox container (docs/relay/proxmox.sh runs it for you) or any
# Debian VM or server:
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install-debian.sh)"
#
# Settings come from the environment, or prompts on a terminal:
#   RELAY_HOST         the relay's hostname; RELAY_HOST and *.RELAY_HOST must point here (first install)
#   RELAY_ACME_EMAIL   ACME contact for the relay's certificate (optional)
#   RELAY_ADMIN_USER   create this relay account after installing (optional)
#   P0_RELAY_USER_PASSWORD  its password, for unattended installs (otherwise prompted)
#   P0CODE_REF         branch or tag to install (default: main)
# Setup notes: docs/operations/02_relay-setup.md
set -euo pipefail
export LC_ALL=C.UTF-8

REPO="${P0CODE_REPO:-https://github.com/p0code/p0code}"
REF="${P0CODE_REF:-main}"
NODE_MAJOR=26
PNPM_VERSION=12.14.0
APP=/opt/p0code-relay
DATA=/var/lib/p0code-relay
ENV_FILE=/etc/p0code-relay.env
SERVICE=p0code-relay
RELAY_USER=p0relay

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}
ask() { # ask VAR "Question" [default]
  local value
  if [ -t 0 ]; then
    read -r -p "$2${3:+ [$3]}: " value
  fi
  printf -v "$1" '%s' "${value:-${3:-}}"
}

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo)."
[ -r /etc/os-release ] && . /etc/os-release
[ "${ID:-}" = debian ] || say "This is ${PRETTY_NAME:-not Debian}; continuing, but only Debian is tested."
command -v systemctl >/dev/null || die "systemd is required."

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
  relay_host_lower="$(printf '%s' "$RELAY_HOST" | tr '[:upper:]' '[:lower:]')"
  case "$relay_host_lower" in
    example.com | *.example.com | example.net | *.example.net | example.org | *.example.org)
      die "RELAY_HOST is still the documentation placeholder ($RELAY_HOST). Use a domain you own."
      ;;
  esac
  [ -n "${RELAY_ACME_EMAIL+set}" ] || ask RELAY_ACME_EMAIL "ACME email for its certificate (optional)"
  [[ "$RELAY_HOST" =~ ^[a-zA-Z0-9.-]+$ ]] || die "Invalid relay hostname."
  [[ "${RELAY_ACME_EMAIL:-}" =~ ^[a-zA-Z0-9_.+@%-]*$ ]] || die "Invalid certificate email."
  [[ -z "${RELAY_DEPLOY_SERVERS:-}" || "$RELAY_DEPLOY_SERVERS" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || die "Invalid deploy server origin."
  say "Writing $ENV_FILE"
  umask 077
  cat >"$ENV_FILE" <<EOF
# p0code relay settings. Restart after changes: systemctl restart $SERVICE
# All options: docs/operations/02_relay-setup.md
RELAY_HOST=$RELAY_HOST
RELAY_DEPLOY_SERVERS=${RELAY_DEPLOY_SERVERS:-}
RELAY_ACME_EMAIL=${RELAY_ACME_EMAIL:-}
RELAY_STATE=$DATA/state.sqlite
RELAY_CERT_DIR=$DATA/certs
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
trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 --branch "$REF" --filter=blob:none --sparse "$REPO" "$work/src"
git -C "$work/src" sparse-checkout set apps/relay packages/relay-tunnel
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
say "Installing dependencies"
(cd "$build" && PATH="/opt/node/bin:$PATH" NPM_CONFIG_UPDATE_NOTIFIER=false /opt/node/bin/npx -y "pnpm@$PNPM_VERSION" install --prod --ignore-scripts --no-frozen-lockfile --silent)
chown -R root:root "$build"
chmod -R go-w "$build"

cat >"/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=p0code relay
Wants=network-online.target
After=network-online.target
# A failed certificate order keeps the relay up and backs off inside the process, so restarts are
# only for crashes. The limit still stops a crash loop from hammering the host.
StartLimitIntervalSec=1h
StartLimitBurst=4

[Service]
User=$RELAY_USER
Group=$RELAY_USER
EnvironmentFile=$ENV_FILE
WorkingDirectory=$APP
ExecStart=/usr/local/bin/node apps/relay/src/cli.ts serve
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

# Admin commands (user add, enroll, ls, revoke, block) against the same state as the service.
cat >/usr/local/bin/hhh-relay <<EOF
#!/bin/sh
set -a
. $ENV_FILE
set +a
cd $APP
exec runuser -u $RELAY_USER -- /usr/local/bin/node apps/relay/src/cli.ts "\$@"
EOF
chmod 755 /usr/local/bin/hhh-relay
cat >/usr/local/bin/p0code-relay-update <<EOF
#!/bin/sh
# Fetches the latest installer and reinstalls the relay; settings and accounts are kept.
ref="\${P0CODE_REF:-$REF}"
exec env P0CODE_REF="\$ref" bash -c "\$(curl -fsSL "https://raw.githubusercontent.com/p0code/p0code/\$ref/docs/relay/install-debian.sh")"
EOF
chmod 755 /usr/local/bin/p0code-relay-update

systemctl daemon-reload
systemctl stop "$SERVICE" 2>/dev/null || true
rm -rf "$APP"
mv "$build" "$APP"
systemctl enable "$SERVICE" >/dev/null 2>&1
started=false
if getent ahosts "$RELAY_HOST" >/dev/null 2>&1; then
  say "Starting the relay ($revision)"
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  systemctl reset-failed "$SERVICE" 2>/dev/null || true
  systemctl start "$SERVICE"
  for _ in $(seq 90); do
    if grep -q "hhh-relay serving" <<<"$(journalctl -u "$SERVICE" --since "$since" -o cat 2>/dev/null)"; then
      started=true
      break
    fi
    systemctl is-failed --quiet "$SERVICE" && break
    sleep 1
  done
  if [ "$started" != true ]; then
    journalctl -u "$SERVICE" --since "$since" -o cat -n 15 --no-pager >&2 || true
    say "The relay did not come up yet. It needs DNS and port 80 reaching this machine to get its certificate."
  fi
else
  say "$RELAY_HOST does not resolve yet, so the relay is installed but not started."
fi

if [ -n "${RELAY_ADMIN_USER:-}" ]; then
  if grep -q "\"$RELAY_ADMIN_USER\"" <<<"$(hhh-relay user list 2>/dev/null)"; then
    say "Relay account $RELAY_ADMIN_USER already exists"
  else
    say "Creating relay account $RELAY_ADMIN_USER"
    hhh-relay user add "$RELAY_ADMIN_USER"
  fi
fi

addresses="$(hostname -I 2>/dev/null | xargs || true)"
echo
if [ "$started" = true ]; then
  say "p0code relay $revision is running"
else
  say "p0code relay $revision is installed"
fi
cat <<EOF
  Settings:  $ENV_FILE   (systemctl restart $SERVICE after changes)
  Logs:      journalctl -u $SERVICE -f
  Update:    p0code-relay-update
  Accounts:  hhh-relay user add <name>   ·   hhh-relay enroll   ·   hhh-relay ls

Before environments can link:
  1. DNS: point A records for $RELAY_HOST and *.$RELAY_HOST at your public IP.
  2. Router: forward TCP 80 and 443 straight to this machine (${addresses:-its LAN address}).
     No reverse proxy or CDN in front: TLS must reach the relay untouched.
  3. In p0code: Settings → Sharing & access → Self-hosted relay → Link relay, with https://$RELAY_HOST
     and your relay account.
EOF
if [ "$started" != true ]; then
  echo "  Then start it: systemctl restart $SERVICE   (watch: journalctl -u $SERVICE -f)"
fi
