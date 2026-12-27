#!/usr/bin/env bash
# Self-hosted p0code relay installer (Docker Compose, or Proxmox VE LXC when run on a PVE host).
#   curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install.sh | bash
#
# Optional environment variables for unattended or preconfigured installs:
#   RELAY_HOST              Relay DNS hostname (e.g. relay.yourdomain.com)
#   RELAY_MODE              direct | reverse-proxy | passthrough | shared-ip
#   RELAY_BEHIND_PROXY      1 to select reverse-proxy mode
#   RELAY_PROXY_PORT        Host HTTP port for reverse-proxy mode (default: 8080)
#   RELAY_TRUSTED_PROXIES   Optional comma-separated reverse proxy IPs/CIDRs
#   PROXY_IP                Existing HTTP proxy IP/hostname for shared-ip mode (or "passthrough"/"reverse-proxy")
#   PROXY_HTTP_PORT / PROXY_TLS_PORT   Existing proxy ports for shared-ip mode (defaults: 80 / 443)
#   EDGE_HTTP_PORT / EDGE_TLS_PORT     HAProxy edge ports for shared-ip mode (defaults: 8080 / 8443)
#   RELAY_ACME_EMAIL        Optional ACME contact email (E2E modes)
#   RELAY_DEPLOY_SERVERS    Optional comma-separated HTTPS p0server panel origins
#   RELAY_ADMIN_USER        Initial admin username (default: admin; set empty to skip)
#   P0_RELAY_USER_PASSWORD  Initial admin password for unattended installs (12+ chars)
#   RELAY_INSTALL_DIR       Compose directory (default: ~/p0code-relay)
#   P0CODE_REF              Git branch/tag (default: main)
set -euo pipefail
umask 077

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# fetch URL OUT [curl options]. Gives up on a stalled transfer and starts over, up to 3 times.
# Errors name OUT, not URL, because P0CODE_RAW may carry credentials.
fetch() {
  local url=$1 out=$2 attempt code status
  shift 2
  for attempt in 1 2 3; do
    status=0
    code=$(curl -fL --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$@" \
      -w '%{http_code}' "$url" -o "$out") || status=$?
    [[ "$status" != 0 ]] || return 0
    # A missing file or full disk will not fix itself.
    case "$status:$code" in
      22:408 | 22:429) ;;
      22:4* | 23:*) break ;;
    esac
    if [[ "$attempt" != 3 ]]; then
      echo "Download failed or stalled (curl exit $status). Retrying ($((attempt + 1))/3)..." >&2
      sleep $((attempt * 2))
    fi
  done
  die "Could not download ${out##*/} (curl exit $status, HTTP ${code:-000}). Check the error above and your network, then rerun."
}

is_interactive() {
  [[ -z "${RELAY_NONINTERACTIVE:-}" && -t 1 && -r /dev/tty ]]
}

ask() { # ask VAR "Prompt" [default]
  local value=""
  is_interactive || die "Run this installer from an interactive terminal, or pass required settings via environment variables."
  if [[ -n "${3:-}" ]]; then
    printf '%s [%s]: ' "$2" "$3" >/dev/tty
  else
    printf '%s: ' "$2" >/dev/tty
  fi
  IFS= read -r value </dev/tty || die "Run this installer from an interactive terminal."
  printf -v "$1" '%s' "${value:-${3:-}}"
}

is_valid_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ && "$1" -le 65535 ]]
}

port_in_use() {
  local port=$1 listeners
  if listeners=$(ss -H -ltn 2>/dev/null); then
    awk -v port="$port" '$4 ~ (":" port "$") { found=1 } END { exit !found }' <<<"$listeners"
    return
  fi
  # BusyBox lsof may ignore these filters and exit successfully. Only
  # accept a matching socket name from lsof's machine-readable output.
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fn 2>/dev/null | grep -E "^n.*:${port}$" >/dev/null; then
    return 0
  fi
  ( : >/dev/tcp/127.0.0.1/"$port" ) 2>/dev/null
}

check_port() {
  local port=$1 hint=${2:-}
  is_valid_port "$port" || die "Use a port from 1 to 65535."
  if port_in_use "$port"; then
    if [[ -n "$hint" ]]; then
      die "Port $port is already in use. $hint"
    fi
    die "Port $port is already in use."
  fi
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

validate_host() {
  local h=$1
  [[ "$h" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
    die "Enter a DNS hostname without a path or port."
  [[ ! "$h" =~ (^|\.)example\.(org|com|net)$ ]] ||
    die "Use a domain you own, not an example placeholder."
}

validate_username() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9_.-]{2,31}$ ]] ||
    die "Username must be 3-32 lowercase letters, digits, dots, dashes, or underscores."
}

validate_deploy_servers() {
  local raw=$1 entry cleaned=""
  [[ -n "$raw" ]] || { printf ''; return 0; }
  local IFS=,
  for entry in $raw; do
    entry=$(printf '%s' "$entry" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    [[ -n "$entry" ]] || continue
    [[ "$entry" =~ ^[Hh][Tt][Tt][Pp][Ss]://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] ||
      die "RELAY_DEPLOY_SERVERS must be comma-separated bare HTTPS origins without paths or tokens."
    entry=$(printf '%s' "${entry%/}" | tr '[:upper:]' '[:lower:]')
    cleaned="${cleaned:+${cleaned},}${entry}"
  done
  printf '%s' "$cleaned"
}

check_proxy_address() {
  local addr=$1 hint=$2
  [[ "$addr" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && "$addr" != 127.* && "$addr" != localhost && "$addr" != "$host" ]] ||
    die "Use the proxy's private IPv4 address or internal DNS name, without a port. $hint"
  if [[ "$addr" =~ ^[0-9.]+$ ]]; then
    [[ "$addr" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] ||
      die "'$addr' is not a full IPv4 address. $hint"
    for octet in "${BASH_REMATCH[@]:1:4}"; do
      (( 10#$octet <= 255 )) || die "'$addr' is not a valid IPv4 address. $hint"
    done
  fi
}

check_compose() {
  local version
  version=$(docker compose version --short)
  [[ "$version" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+) ]] &&
    (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && (BASH_REMATCH[2] > 23 || (BASH_REMATCH[2] == 23 && BASH_REMATCH[3] >= 1))) )) ||
    die "The relay Compose file needs Docker Compose 2.23.1 or newer."
}

read_env_value() {
  local key=$1 file=$2
  sed -n "s/^${key}=//p" "$file" | tail -n 1
}

# The EXIT trap runs after main returns, so its directory must outlive the function.
main() {
  if command -v pct >/dev/null 2>&1 && command -v pveam >/dev/null 2>&1; then
    echo "Proxmox VE detected. The relay will run in a new unprivileged Debian container."
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    fetch "${P0CODE_RAW:-https://raw.githubusercontent.com/p0code/p0code/${P0CODE_REF:-main}}/docs/relay/proxmox.sh" "$tmp/proxmox.sh" -sS
    # Keep guest prompts on the host console when invoked via curl | bash.
    RELAY_ADMIN_USER="${RELAY_ADMIN_USER-admin}" bash "$tmp/proxmox.sh" </dev/tty
    return
  fi

  docker compose version >/dev/null || die "Install Docker with Compose first."
  docker info >/dev/null || die "Start Docker and use an account with Docker access."
  [[ $(docker info --format '{{.OSType}}') == linux ]] || die "Switch Docker to Linux containers."

  local ref=${P0CODE_REF:-main}
  local raw=${P0CODE_RAW:-"https://raw.githubusercontent.com/p0code/p0code/$ref"}
  local dir=${RELAY_INSTALL_DIR:-"$HOME/p0code-relay"}
  mkdir -p "$dir"
  cd "$dir"

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT

  if [[ -e .env && ! -e .p0code-installer ]]; then
    die "Existing .env in $dir. Choose an empty RELAY_INSTALL_DIR."
  fi

  local host=""
  if [[ ! -f .env ]]; then
    check_compose
    [[ ! -e docker-compose.yml && ! -e docker-compose.yaml && ! -e compose.yaml && ! -e compose.yml && ! -e docker-compose.override.yml && ! -e docker-compose.override.yaml ]] ||
      die "Existing Compose file in $dir. Set RELAY_INSTALL_DIR to an empty directory."

    host=${RELAY_HOST:-}
    [[ -n "$host" ]] || ask host "Your relay hostname (e.g. relay.yourdomain.com)"
    host=$(normalize_host "$host")
    validate_host "$host"

    local mode=${RELAY_MODE:-}
    local proxy=${PROXY_IP:-${RELAY_NPM_IP:-}}
    if [[ -z "$mode" ]]; then
      if [[ "${RELAY_BEHIND_PROXY:-}" =~ ^(1|true|yes|on|TRUE|YES|ON)$ ]]; then
        mode=reverse-proxy
      elif [[ "$proxy" == reverse-proxy || "$proxy" == behind-proxy ]]; then
        mode=reverse-proxy
      elif [[ "$proxy" == passthrough ]]; then
        mode=passthrough
      elif [[ -n "$proxy" ]]; then
        mode=shared-ip
      elif is_interactive; then
        echo
        echo "How will public HTTPS traffic reach this relay?"
        echo "  1) Direct on ports 80 and 443 (dedicated IP, end-to-end TLS)"
        echo "  2) Behind an HTTP reverse proxy like Nginx Proxy Manager / Caddy / Traefik (no router changes)"
        echo "  3) Behind your own TCP/SNI passthrough proxy (Nginx stream / HAProxy / Traefik TCP)"
        echo "  4) Built-in HAProxy shared-IP router (advanced E2E sharing one IP with an HTTP proxy)"
        local choice=""
        ask choice "Select mode (1-4)" "1"
        case "$choice" in
          1 | direct) mode=direct ;;
          2 | reverse-proxy | behind-proxy) mode=reverse-proxy ;;
          3 | passthrough) mode=passthrough ;;
          4 | shared-ip) mode=shared-ip ;;
          *) die "Choose 1, 2, 3, or 4." ;;
        esac
      else
        mode=direct
      fi
    fi

    case "$mode" in
      behind-proxy) mode=reverse-proxy ;;
      direct | reverse-proxy | passthrough | shared-ip) ;;
      *) die "Unknown RELAY_MODE '$mode'. Use direct, reverse-proxy, passthrough, or shared-ip." ;;
    esac

    local proxy_port=${RELAY_PROXY_PORT:-8080}
    local passthrough_http=${RELAY_PASSTHROUGH_HTTP_PORT:-18080}
    local passthrough_tls=${RELAY_PASSTHROUGH_TLS_PORT:-18443}
    local edge_http=${EDGE_HTTP_PORT:-8080}
    local edge_tls=${EDGE_TLS_PORT:-8443}
    local proxy_http=${PROXY_HTTP_PORT:-80}
    local proxy_tls=${PROXY_TLS_PORT:-443}
    local acme_email=${RELAY_ACME_EMAIL:-}

    case "$mode" in
      direct)
        check_port 80 "Choose mode 2 (reverse-proxy) if Nginx Proxy Manager/Caddy already uses 80/443, or mode 3 (passthrough) for a local TCP proxy."
        check_port 443 "Choose mode 2 (reverse-proxy) if Nginx Proxy Manager/Caddy already uses 80/443, or mode 3 (passthrough) for a local TCP proxy."
        if [[ -z "${RELAY_ACME_EMAIL+set}" ]] && is_interactive; then
          ask acme_email "Optional ACME email for Let's Encrypt notifications (Enter to skip)"
        fi
        ;;
      reverse-proxy)
        check_port "$proxy_port" "Set RELAY_PROXY_PORT to another free port."
        ;;
      passthrough)
        [[ "$passthrough_http" != "$passthrough_tls" ]] || die "Choose different HTTP and TLS passthrough ports."
        check_port "$passthrough_http" "Set RELAY_PASSTHROUGH_HTTP_PORT to another free port."
        check_port "$passthrough_tls" "Set RELAY_PASSTHROUGH_TLS_PORT to another free port."
        if [[ -z "${RELAY_ACME_EMAIL+set}" ]] && is_interactive; then
          ask acme_email "Optional ACME email for Let's Encrypt notifications (Enter to skip)"
        fi
        ;;
      shared-ip)
        [[ -n "$proxy" && "$proxy" != reverse-proxy && "$proxy" != behind-proxy && "$proxy" != passthrough ]] ||
          ask proxy "Private IP or internal DNS name of your existing HTTP proxy (e.g. 192.168.1.10 or host.docker.internal)"
        check_proxy_address "$proxy" "Enter all four octets for an IPv4 address, like 192.168.1.10."
        [[ "$edge_http" != "$edge_tls" ]] || die "Choose different HTTP and HTTPS router ports."
        check_port "$edge_http" "Set EDGE_HTTP_PORT to another free port."
        check_port "$edge_tls" "Set EDGE_TLS_PORT to another free port."
        is_valid_port "$proxy_http" || die "PROXY_HTTP_PORT must be 1-65535."
        is_valid_port "$proxy_tls" || die "PROXY_TLS_PORT must be 1-65535."
        if [[ -z "${RELAY_ACME_EMAIL+set}" ]] && is_interactive; then
          ask acme_email "Optional ACME email for Let's Encrypt notifications (Enter to skip)"
        fi
        ;;
    esac

    [[ -z "$acme_email" || "$acme_email" =~ ^[a-zA-Z0-9_.+@%-]+$ ]] || die "Invalid ACME email."

    local deploy=${RELAY_DEPLOY_SERVERS:-}
    if [[ -z "${RELAY_DEPLOY_SERVERS+set}" ]] && is_interactive; then
      ask deploy "Optional p0server panel URL (Enter to skip)"
    fi
    deploy=$(validate_deploy_servers "$deploy")

    touch .p0code-installer
    {
      printf 'RELAY_HOST=%s\n' "$host"
      [[ -n "$acme_email" ]] && printf 'RELAY_ACME_EMAIL=%s\n' "$acme_email"
      [[ -n "$deploy" ]] && printf 'RELAY_DEPLOY_SERVERS=%s\n' "$deploy"
      case "$mode" in
        reverse-proxy)
          printf 'RELAY_BEHIND_PROXY=1\n'
          printf 'RELAY_HTTP_BIND=%s\n' "$proxy_port"
          printf 'RELAY_TLS_BIND=127.0.0.1:0\n'
          [[ -n "${RELAY_TRUSTED_PROXIES:-}" ]] && printf 'RELAY_TRUSTED_PROXIES=%s\n' "$RELAY_TRUSTED_PROXIES"
          ;;
        passthrough)
          printf 'RELAY_HTTP_BIND=127.0.0.1:%s\n' "$passthrough_http"
          printf 'RELAY_TLS_BIND=127.0.0.1:%s\n' "$passthrough_tls"
          ;;
        shared-ip)
          printf 'COMPOSE_PROFILES=shared-ip\n'
          printf 'PROXY_IP=%s\n' "$proxy"
          printf 'PROXY_HTTP_PORT=%s\n' "$proxy_http"
          printf 'PROXY_TLS_PORT=%s\n' "$proxy_tls"
          printf 'EDGE_HTTP_PORT=%s\n' "$edge_http"
          printf 'EDGE_TLS_PORT=%s\n' "$edge_tls"
          printf 'RELAY_HTTP_BIND=127.0.0.1:0\n'
          printf 'RELAY_TLS_BIND=127.0.0.1:0\n'
          ;;
      esac
    } >.env
  fi

  # Strip CRLF in case .env was edited on Windows.
  sed $'s/\r$//' .env >"$tmp/settings"
  host=$(read_env_value RELAY_HOST "$tmp/settings")
  [[ -n "$host" ]] || die "Missing RELAY_HOST in $dir/.env"
  host=$(normalize_host "$host")
  validate_host "$host"
  export RELAY_HOST="$host"
  # Compose gives exported variables precedence over .env. Use the same saved topology
  # for the containers as for the checks and instructions below.
  unset COMPOSE_PROFILES RELAY_BEHIND_PROXY RELAY_HTTP_BIND RELAY_TLS_BIND RELAY_IP
  unset EDGE_HTTP_PORT EDGE_TLS_PORT PROXY_IP PROXY_HTTP_PORT PROXY_TLS_PORT

  local files=()
  if [[ -f docker-compose.yml ]]; then
    # Preserve legacy two-file installations and any local edits.
    files=(-f docker-compose.yml)
    if grep -qx 'RELAY_IP=relay' "$tmp/settings"; then
      [[ -f docker-compose.override.yml ]] ||
        die "Restore docker-compose.override.yml or migrate to docker-compose.yaml (see docs/operations/02_relay-setup.md)."
      files+=(-f docker-compose.override.yml)
    fi
  else
    if [[ ! -f docker-compose.yaml ]]; then
      fetch "$raw/docs/relay/docker-compose.yaml" "$tmp/docker-compose.yaml" -sS
      mv "$tmp/docker-compose.yaml" docker-compose.yaml
    fi
    files=(-f docker-compose.yaml)
  fi

  local behind_proxy=false shared=false passthrough=false
  if grep -Eq '^RELAY_BEHIND_PROXY=(1|true|yes|on|TRUE|YES|ON)$' "$tmp/settings"; then
    behind_proxy=true
  fi
  if grep -Eq '^(COMPOSE_PROFILES=.*shared-ip|RELAY_IP=relay)' "$tmp/settings"; then
    check_compose
    shared=true
    local saved_proxy
    saved_proxy=$(read_env_value PROXY_IP "$tmp/settings")
    check_proxy_address "$saved_proxy" "Fix PROXY_IP in $dir/.env and rerun."
  fi
  if [[ $behind_proxy == false && $shared == false ]] && grep -qx 'RELAY_HTTP_BIND=127\.0\.0\.1:.*' "$tmp/settings"; then
    passthrough=true
  fi

  compose() { docker compose --env-file .env "${files[@]}" "$@"; }
  compose config -q

  local image_repo image_tag target_image
  image_repo=$(read_env_value RELAY_IMAGE "$tmp/settings")
  image_tag=$(read_env_value RELAY_VERSION "$tmp/settings")
  image_repo=${image_repo:-ghcr.io/p0code/p0code-relay}
  image_tag=${image_tag:-latest}
  target_image="${image_repo}:${image_tag}"

  local build=false
  if [[ "$ref" != main || "${RELAY_BUILD_FROM_SOURCE:-}" == 1 ]]; then
    build=true
  elif ! compose pull relay; then
    build=true
    echo "Could not pull $target_image (see the error above). Building it from source instead."
  fi

  if [[ $build == true ]]; then
    # The fallback must not silently tag main as a pinned release.
    local source_ref release=""
    source_ref=$(read_env_value RELAY_SOURCE_REF "$tmp/settings")
    if [[ "$image_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]; then
      source_ref=${source_ref:-$image_tag}
      [[ "$source_ref" == "$image_tag" ]] || die "RELAY_SOURCE_REF conflicts with RELAY_VERSION=$image_tag."
    fi
    source_ref=${source_ref:-$ref}
    if [[ "$source_ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]; then
      release=${source_ref#v}
    fi
    # GitHub sends no total size, so curl's meter shows received bytes and speed, not a percentage.
    echo "[1/3] Downloading p0code source ($source_ref). The total size is not known in advance."
    fetch "https://codeload.github.com/p0code/p0code/tar.gz/$source_ref" "$tmp/source.tar.gz"
    echo "[2/3] Unpacking source..."
    mkdir -p "$tmp/src"
    # Skip the largest trees; the relay image uses none of them.
    tar -C "$tmp/src" -xzf "$tmp/source.tar.gz" --strip-components=1 \
      --exclude='*/.repos' --exclude='*/apps/mobile' --exclude='*/apps/web' --exclude='*/apps/server' ||
      die "Could not unpack the source. Check free space in ${TMPDIR:-/tmp}, then rerun."
    echo "[3/3] Building $target_image. The first build can take several minutes..."
    docker build -t "$target_image" --build-arg "RELAY_RELEASE=$release" -f "$tmp/src/apps/relay/Dockerfile" "$tmp/src" ||
      die "The relay image build failed. See the build output above."
  fi

  if [[ $shared == true ]]; then
    compose pull router
  fi

  if ! compose up -d --pull never --no-build; then
    compose ps -a >&2
    die "Failed to start containers. Check occupied ports with 'docker compose config' in $dir."
  fi

  relay_cli() {
    compose exec -T relay sh -c 'if command -v p0relay >/dev/null 2>&1; then exec p0relay "$@"; else exec node /app/apps/relay/src/cli.ts "$@"; fi' -- "$@"
  }

  # True when the relay's own health marker answers over public HTTPS.
  public_health_ok() {
    local headers
    headers=$(curl -fsS --max-time 4 -D - "https://$1/healthz" 2>/dev/null) || return 1
    grep -qi '^x-p0code-relay:[[:space:]]*health' <<<"$headers" &&
      [[ "$(printf '%s\n' "$headers" | tail -n 1 | tr -d '\r')" == ok ]]
  }

  # One-time link (1 hour) so nobody types the password into each machine. Interactive only, so
  # unattended logs never hold a live token.
  print_setup_link() {
    is_interactive || return 0
    local link
    if ! link=$(relay_cli connect 2>"$tmp/connect-error"); then
      cat "$tmp/connect-error" >&2
      echo "Run 'docker compose exec relay p0relay connect --user NAME' with your account, or sign in with your relay URL."
      return 0
    fi
    echo
    echo "Setup link (works once, expires in 1 hour, treat it like a password):"
    echo "  $link"
    echo "Paste it into p0code: Settings → Sharing & access → Self-hosted relay. For another machine run:"
    echo "  cd $dir && docker compose exec relay p0relay connect"
  }

  local users=""
  for attempt in {1..15}; do
    if users=$(relay_cli user list 2>"$tmp/startup-error"); then break; fi
    if [[ "$attempt" == 15 ]]; then
      cat "$tmp/startup-error" >&2
      compose logs --tail=20 relay >&2 || true
      die "Relay container failed to initialize. Check logs in $dir."
    fi
    sleep 1
  done

  local admin_user=${RELAY_ADMIN_USER-admin}
  if [[ "$users" == "[]" && -n "$admin_user" ]]; then
    validate_username "$admin_user"
    if [[ -n "${P0_RELAY_USER_PASSWORD:-}" ]]; then
      compose exec -T -e P0_RELAY_USER_PASSWORD relay sh -c \
        'if command -v p0relay >/dev/null 2>&1; then exec p0relay "$@"; else exec node /app/apps/relay/src/cli.ts "$@"; fi' \
        -- user add "$admin_user"
    elif is_interactive; then
      echo "Create the relay account '$admin_user'. Type a password (12+ characters) or press Enter to generate one."
      compose exec relay sh -c \
        'if command -v p0relay >/dev/null 2>&1; then exec p0relay "$@"; else exec node /app/apps/relay/src/cli.ts "$@"; fi' \
        -- user add "$admin_user" </dev/tty
    else
      echo "No relay accounts exist yet. Create one with: cd $dir && docker compose exec relay p0relay user add $admin_user"
    fi
  fi

  if [[ $behind_proxy == true ]]; then
    local listen_port
    listen_port=$(compose port relay 80 2>/dev/null | head -1 | sed 's/.*://')
    relay_cli healthcheck || die "Local relay healthcheck failed. Run 'docker compose logs relay' in $dir."
    echo
    echo "Relay is running locally on HTTP port ${listen_port:-8080} (behind-proxy mode)."
    echo "Restrict this port to your proxy. Set RELAY_TRUSTED_PROXIES in .env to its IP for per-client rate limits."
    echo "Next steps (no router port-forward changes needed):"
    echo "  1. In your reverse proxy (NPM / NPMplus / Caddy / Traefik), add a Proxy Host covering"
    echo "     BOTH '$host' and '*.$host' forwarding to http://<this-host-ip>:${listen_port:-8080}"
    echo "     with WebSockets Support enabled. Attach one certificate for both names (DNS challenge) and enable Force SSL."
    echo "  2. Verify HTTPS and wildcard routing: cd $dir && docker compose exec relay p0relay doctor"
    echo "  3. Get a one-time setup link and paste it into p0code (Settings → Sharing & access → Self-hosted relay):"
    echo "     cd $dir && docker compose exec relay p0relay connect"
    if public_health_ok "$host"; then
      echo
      echo "Verified: https://$host/healthz answers through your reverse proxy."
      if relay_cli doctor; then
        print_setup_link
      else
        echo "Check the failed items above before linking a machine."
      fi
    else
      echo
      echo "Not reachable yet: https://$host/healthz did not answer from this host. That is expected until the Proxy Host exists."
      echo "Once configured, open https://$host from mobile data and look for 'Relay reachable'."
    fi
    return 0
  fi

  if [[ $passthrough == true ]]; then
    local http_bind tls_bind
    http_bind=$(compose port relay 80 2>/dev/null | head -1)
    tls_bind=$(compose port relay 443 2>/dev/null | head -1)
    echo
    echo "Relay is running in local TCP/SNI passthrough mode."
    echo "Next steps:"
    echo "  1. In your TCP proxy (Nginx stream / HAProxy / Traefik TCP), route '$host' and '*.$host':"
    echo "     - HTTP (port 80, preserving Host, no HTTPS redirect) → ${http_bind:-127.0.0.1:18080}"
    echo "     - Raw TLS passthrough (port 443, SNI-routed)         → ${tls_bind:-127.0.0.1:18443}"
    echo "  2. Once routing is active, trigger an immediate certificate check:"
    echo "     cd $dir && docker compose kill -s HUP relay && docker compose exec relay p0relay doctor"
    echo "  3. Create a private setup link for p0code: cd $dir && docker compose exec relay p0relay connect"
    return 0
  fi

  if [[ $shared == true ]]; then
    local router_http router_tls
    router_http=$(compose port router 8080 2>/dev/null | head -1 | sed 's/.*://')
    router_tls=$(compose port router 8443 2>/dev/null | head -1 | sed 's/.*://')
    echo
    echo "Relay and shared-IP HAProxy router are running."
    echo "Next steps (keep your existing proxy running until verified):"
    echo "  1. Test an existing site through this host on port ${router_tls:-8443} before changing router forwards."
    echo "  2. Forward public TCP 80 → port ${router_http:-8080} and TCP 443 → port ${router_tls:-8443} on this host."
    echo "  3. Trigger certificate issuance and verify:"
    echo "     cd $dir && docker compose kill -s HUP relay && docker compose exec relay p0relay doctor"
    echo "  4. Create a private setup link for p0code: cd $dir && docker compose exec relay p0relay connect"
    echo "  Note: Behind HAProxy, existing sites see the router IP. Review IP allowlists/rate limits."
    return 0
  fi

  echo "Waiting for public HTTPS certificate for https://$host (up to 45s)..."
  for attempt in {1..15}; do
    if public_health_ok "$host"; then
      if relay_cli doctor; then
        echo
        echo "Ready! In p0code: Settings → Sharing & access → Self-hosted relay → https://$host"
        print_setup_link
      else
        echo "HTTPS is responding. Check the failed items above before linking a machine."
      fi
      return 0
    fi
    sleep 3
  done

  echo
  echo "Relay container is running, but public HTTPS at https://$host/healthz is not reachable from this host yet."
  relay_cli doctor || true
  echo
  echo "If DNS or port 80/443 forwarding was not ready yet, finish setting it up and run:"
  echo "  cd $dir && docker compose kill -s HUP relay && docker compose exec relay p0relay doctor"
  echo "If your router lacks NAT loopback, test https://$host/healthz from mobile data."
}

main "$@"
