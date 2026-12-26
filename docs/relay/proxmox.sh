#!/usr/bin/env bash
# Run on a Proxmox VE host. Creates a Debian container and installs the p0code relay in it:
#
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/proxmox.sh)"
#
# It asks for anything not set in the environment:
#   RELAY_HOST, RELAY_BEHIND_PROXY, RELAY_ACME_EMAIL, RELAY_ADMIN_USER   relay settings
#   CTID (next free id)   CT_HOSTNAME (p0code-relay)   CORES (1)   MEMORY (512 MB)   DISK (4 GB)
#   STORAGE (first storage for containers)   TEMPLATE_STORAGE (first storage for templates)
#   BRIDGE (vmbr0)   IP (dhcp, or a CIDR like 192.168.1.50/24)   GATEWAY (with a static IP)
#   P0CODE_REF (main), RELAY_APP_UPDATES (see install-debian.sh)
# To install into a Debian VM instead, run install-debian.sh inside the VM.
set -euo pipefail

REF="${P0CODE_REF:-main}"
RAW="${P0CODE_RAW:-https://raw.githubusercontent.com/p0code/p0code/$REF}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}
ask() { # ask VAR "Question" [default]
  local value=""
  read -r -p "$2${3:+ [$3]}: " value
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
      die "Use comma-separated bare HTTPS panel origins without paths or tokens."
    entry="$(printf '%s' "${entry%/}" | tr '[:upper:]' '[:lower:]')"
    cleaned="${cleaned:+${cleaned},}${entry}"
  done
  printf '%s' "$cleaned"
}

[ "$(id -u)" -eq 0 ] || die "Run as root on the Proxmox host."
command -v pct >/dev/null && command -v pveam >/dev/null || die "Run this on a Proxmox VE host."
[ -t 0 ] || [ -n "${RELAY_HOST:-}" ] || die "Run it from a terminal, or set RELAY_HOST."

first_storage() { pvesm status -content "$1" 2>/dev/null | awk 'NR > 1 && $3 == "active" {print $1; exit}'; }

[ -n "${RELAY_HOST:-}" ] || ask RELAY_HOST "Relay hostname"
RELAY_HOST="$(normalize_host "$RELAY_HOST")"
[[ "$RELAY_HOST" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
  die "Enter a DNS hostname without a path or port."
case "$RELAY_HOST" in
  example.com | *.example.com | example.net | *.example.net | example.org | *.example.org)
    die "RELAY_HOST is still the documentation placeholder ($RELAY_HOST). Use a domain you own."
    ;;
esac

if [ -z "${RELAY_BEHIND_PROXY+set}" ] && [ -t 0 ]; then
  ask behind_choice "Behind an HTTP reverse proxy like Nginx Proxy Manager / Caddy (y/N)?" "N"
  case "$behind_choice" in
    [Yy] | [Yy][Ee][Ss]) RELAY_BEHIND_PROXY=1 ;;
    *) RELAY_BEHIND_PROXY="" ;;
  esac
fi
if ! [[ "${RELAY_BEHIND_PROXY:-}" =~ ^(1|true|yes|on|TRUE|YES|ON)$ ]]; then
  [ -n "${RELAY_ACME_EMAIL+set}" ] || ask RELAY_ACME_EMAIL "ACME email for its certificate (optional)"
else
  RELAY_ACME_EMAIL="${RELAY_ACME_EMAIL:-}"
fi
[ -n "${RELAY_ADMIN_USER+set}" ] || ask RELAY_ADMIN_USER "Relay account to create (optional)"
if [ -n "${RELAY_ADMIN_USER:-}" ]; then
  [[ "$RELAY_ADMIN_USER" =~ ^[a-z0-9][a-z0-9_.-]{2,31}$ ]] ||
    die "Relay account username must be 3-32 lowercase letters, digits, dots, dashes, or underscores."
fi
if [ -t 0 ] && [ -z "${RELAY_DEPLOY_SERVERS+set}" ]; then
  ask RELAY_DEPLOY_SERVERS "Optional p0server panel URL (Enter to skip)"
fi
RELAY_DEPLOY_SERVERS="$(validate_deploy_servers "${RELAY_DEPLOY_SERVERS:-}")"

CTID="${CTID:-$(pvesh get /cluster/nextid)}"
CT_HOSTNAME="${CT_HOSTNAME:-p0code-relay}"
STORAGE="${STORAGE:-$(first_storage rootdir)}"
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-$(first_storage vztmpl)}"
BRIDGE="${BRIDGE:-vmbr0}"
[ -n "${IP:-}" ] || ask IP "Container IP (dhcp or CIDR like 192.168.1.50/24)" dhcp
if [ "$IP" != dhcp ] && [ -z "${GATEWAY:-}" ]; then ask GATEWAY "Gateway"; fi
[ -n "$STORAGE" ] || die "No active storage accepts containers; set STORAGE."
[ -n "$TEMPLATE_STORAGE" ] || die "No active storage accepts templates; set TEMPLATE_STORAGE."
pct status "$CTID" >/dev/null 2>&1 && die "Container $CTID already exists; set CTID."

if pct list | awk -v name="$CT_HOSTNAME" 'NR>1 && $NF==name {found=1} END {exit !found}'; then
  die "A container named $CT_HOSTNAME already exists. Run pct list to find it. Update an installed relay with pct exec ID -- p0code-relay-update."
fi
installer="$(mktemp)"
trap 'rm -f "$installer"' EXIT
curl -fsSL --retry 2 "$RAW/docs/relay/install-debian.sh" -o "$installer"
bash -n "$installer"

say "Finding the latest Debian template"
pveam update >/dev/null || true
arch="$(dpkg --print-architecture)"
catalog="$(pveam available --section system)"
candidates="$(awk -v arch="$arch" '$2 ~ ("^debian-[0-9]+-standard_.*_" arch "[.]tar[.]") {
  split($2, parts, "-"); if (parts[2] >= 12) print $2
}' <<<"$catalog" | sort -Vr)"
[ -n "$candidates" ] || die "No Debian 12 or newer $arch template is available from pveam."
template=""
while IFS= read -r candidate; do
  volume="$TEMPLATE_STORAGE:vztmpl/$candidate"
  if ! pveam list "$TEMPLATE_STORAGE" | awk -v vol="$volume" '$1 == vol {found=1} END {exit !found}'; then
    say "Downloading $candidate"
    pveam download "$TEMPLATE_STORAGE" "$candidate" || continue
  fi
  say "Checking $volume before creating a container"
  archive="$(pvesm path "$volume")" || continue
  if tar -tf "$archive" >/dev/null; then
    template="$candidate"
    break
  fi
  echo "Cannot read $archive. Leaving it untouched and trying the next Debian template." >&2
done <<<"$candidates"
[ -n "$template" ] || die "No readable template. Check storage and re-download the Debian template in Proxmox before retrying."

if [ -n "$RELAY_ADMIN_USER" ] && [ -z "${P0_RELAY_USER_PASSWORD:-}" ]; then
  while :; do
    read -r -s -p "Password for $RELAY_ADMIN_USER (12+ characters, Enter to generate): " P0_RELAY_USER_PASSWORD
    echo
    if [ -z "$P0_RELAY_USER_PASSWORD" ] && [ -t 0 ]; then
      P0_RELAY_USER_PASSWORD="$(openssl rand -hex 18)"
      printf 'Generated password for %s: %s\nSave it in a password manager.\n' "$RELAY_ADMIN_USER" "$P0_RELAY_USER_PASSWORD" >/dev/tty
      break
    fi
    read -r -s -p "Confirm password: " confirm
    echo
    [ "$P0_RELAY_USER_PASSWORD" = "$confirm" ] && [ ${#P0_RELAY_USER_PASSWORD} -ge 12 ] && break
    echo "Passwords must match and be at least 12 characters."
  done
fi

net="name=eth0,bridge=$BRIDGE,ip=$IP"
[ "$IP" = dhcp ] || net="$net,gw=$GATEWAY"
say "Creating container $CTID ($CT_HOSTNAME) on $STORAGE"
if ! pct create "$CTID" "$TEMPLATE_STORAGE:vztmpl/$template" \
  --hostname "$CT_HOSTNAME" \
  --ostype debian \
  --unprivileged 1 \
  --features nesting=1 \
  --cores "${CORES:-1}" \
  --memory "${MEMORY:-512}" \
  --swap 512 \
  --rootfs "$STORAGE:${DISK:-4}" \
  --net0 "$net" \
  --onboot 1 \
  --start 1; then
  echo "Container creation failed using $template. Storage status:" >&2
  pvesm status --storage "$STORAGE" >&2 || true
  if pct status "$CTID" >&2 2>/dev/null; then
    echo "CT $CTID still exists. Inspect it before retrying. Nothing will be deleted." >&2
  fi
  die "Check the first tar, zstd or storage error above. The relay installer has not run in CT $CTID."
fi

say "Waiting for the container's network"
for _ in $(seq 60); do
  pct exec "$CTID" -- getent hosts github.com >/dev/null 2>&1 && break
  sleep 1
done
pct exec "$CTID" -- getent hosts github.com >/dev/null 2>&1 ||
  die "Container $CTID has no network or DNS. Check BRIDGE and IP, then run install-debian.sh inside it, or remove it with: pct destroy $CTID --force"

pct push "$CTID" "$installer" /root/install-relay.sh --perms 0700

# The password goes over stdin so it never shows in a process list.
printf '%s\n' "${P0_RELAY_USER_PASSWORD:-}" | pct exec "$CTID" -- env \
  RELAY_HOST="$RELAY_HOST" \
  RELAY_BEHIND_PROXY="${RELAY_BEHIND_PROXY:-}" \
  RELAY_DEPLOY_SERVERS="${RELAY_DEPLOY_SERVERS:-}" \
  RELAY_ACME_EMAIL="${RELAY_ACME_EMAIL:-}" \
  RELAY_ADMIN_USER="${RELAY_ADMIN_USER:-}" \
  P0CODE_REF="$REF" \
  RELAY_APP_UPDATES="${RELAY_APP_UPDATES:-}" \
  bash -c 'IFS= read -r P0_RELAY_USER_PASSWORD; export P0_RELAY_USER_PASSWORD; trap "rm -f /root/install-relay.sh" EXIT; bash /root/install-relay.sh </dev/null'

echo
say "Container $CTID created. Shell: pct enter $CTID   ·   Update: pct exec $CTID -- p0code-relay-update"
say "Check routing: pct exec $CTID -- p0relay doctor   ·   Private setup link: pct exec $CTID -- p0relay connect"
