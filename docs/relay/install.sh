#!/usr/bin/env bash
# Run with curl -fsSL .../docs/relay/install.sh | bash
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }
ask() {
  printf '%s: ' "$2" >/dev/tty
  IFS= read -r "$1" </dev/tty || die "Run this installer from an interactive terminal."
}
main() {
  if command -v pct >/dev/null && command -v pveam >/dev/null; then
    echo "Proxmox VE detected. The relay will run in a new unprivileged Debian container."
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    curl -fsSL --retry 2 "${P0CODE_RAW:-https://raw.githubusercontent.com/p0code/p0code/${P0CODE_REF:-main}}/docs/relay/proxmox.sh" -o "$tmp/proxmox.sh"
    # curl | bash consumes stdin. Keep the guest setup prompts on the host console.
    RELAY_ADMIN_USER="${RELAY_ADMIN_USER-admin}" RELAY_ACME_EMAIL="${RELAY_ACME_EMAIL-}" \
      bash "$tmp/proxmox.sh" </dev/tty
    return
  fi
  docker compose version >/dev/null || die "Install Docker with Compose first."
  docker info >/dev/null || die "Start Docker and use an account with Docker access."
  [[ $(docker info --format '{{.OSType}}') == linux ]] || die "Switch Docker to Linux containers."
  ref=${P0CODE_REF:-main}
  dir=${RELAY_INSTALL_DIR:-"$HOME/p0code-relay"}
  mkdir -p "$dir"
  cd "$dir"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  if [[ -e .env && ! -e .p0code-installer ]]; then die "Existing .env in $dir. Choose an empty RELAY_INSTALL_DIR."; fi
  if [[ ! -f .env ]]; then
    [[ ! -e docker-compose.yml ]] || die "Existing Compose file in $dir. Set RELAY_INSTALL_DIR to an empty directory."
    host=${RELAY_HOST:-}
    [[ -n "$host" ]] || ask host "Your relay hostname (e.g. relay.yourdomain.com)"
    host=${host#https://}
    host=${host%/}
    [[ "$host" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]] || die "Enter a DNS hostname without a path or port."
    [[ ! "$host" =~ (^|\.)example\.(org|com|net)$ ]] || die "Use a domain you own."
    proxy=${PROXY_IP:-${RELAY_NPM_IP:-}}
    if [[ -z "$proxy" && -t 1 ]]; then
      ask proxy "Sharing an IP with another proxy (NPM, Caddy, Traefik)? Enter its private address or DNS name, or leave blank for direct access"
    fi
    if [[ -n "$proxy" ]]; then
      [[ "$proxy" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && "$proxy" != 127.* && "$proxy" != localhost && "$proxy" != "$host" ]] || die "Use the proxy's private address or internal DNS name, without a port."
      http=${PROXY_HTTP_PORT:-80}
      tls=${PROXY_TLS_PORT:-443}
      for port in "$http" "$tls"; do
        [[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || die "Use a proxy port from 1 to 65535."
      done
      [[ ! -e docker-compose.override.yml ]] || die "Choose a directory without a Compose override."
      echo "Relay traffic will go to Docker. Other sites will go to $proxy on $http/$tls."
    else
      echo "Point $host and *.$host at this server. Allow direct TCP 80 and 443."
    fi
    deploy=${RELAY_DEPLOY_SERVERS:-}
    [[ -n "$deploy" ]] || ask deploy "Optional p0server panel URL (Enter to skip)"
    [[ -z "$deploy" || "$deploy" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || die "Use only the HTTPS panel origin, without a token."
    touch .p0code-installer
    printf 'RELAY_HOST=%s\nRELAY_DEPLOY_SERVERS=%s\n' "$host" "${deploy%/}" >.env
    if [[ -n "$proxy" ]]; then
      printf 'RELAY_IP=relay\nPROXY_IP=%s\nRELAY_HTTP_BIND=127.0.0.1:18080\nRELAY_TLS_BIND=127.0.0.1:18443\n' "$proxy" >>.env
      printf 'PROXY_HTTP_PORT=%s\nPROXY_TLS_PORT=%s\n' "$http" "$tls" >>.env
    fi
  fi
  # Windows editors may save the Compose environment file with CRLF.
  sed $'s/\r$//' .env >"$tmp/settings"
  host=$(sed -n 's/^RELAY_HOST=//p' "$tmp/settings")
  [[ -n "$host" ]] || die "Missing RELAY_HOST in $dir/.env"
  # Shell variables override .env in Compose. Use the normalized, persisted host for both checks and startup.
  export RELAY_HOST="$host"
  if [[ ! -f docker-compose.yml ]]; then
    curl -fsSL --retry 2 "https://raw.githubusercontent.com/p0code/p0code/$ref/docs/relay/docker-compose.yml" -o "$tmp/compose"
    mv "$tmp/compose" docker-compose.yml
  fi
  files=(-f docker-compose.yml)
  if grep -qx 'RELAY_IP=relay' "$tmp/settings"; then
    if [[ ! -f docker-compose.override.yml ]]; then
      curl -fsSL --retry 2 "https://raw.githubusercontent.com/p0code/p0code/$ref/docs/relay/shared-ip.yml" -o "$tmp/router"
      # Keep the relay project name and its existing data volume.
      sed '/^name:/d' "$tmp/router" >docker-compose.override.yml
    fi
    files+=(-f docker-compose.override.yml)
  fi
  compose() { docker compose --env-file .env "${files[@]}" "$@"; }
  compose config -q
  if [[ "$ref" != main ]] || grep -qx "RELAY_IMAGE=p0code-relay" "$tmp/settings" || ! compose pull relay; then
    echo "Building the relay from source."
    curl -fsSL --retry 2 "https://codeload.github.com/p0code/p0code/tar.gz/$ref" -o "$tmp/source.tar.gz"
    tar -C "$tmp" -xzf "$tmp/source.tar.gz" --strip-components=1
    docker build -t p0code-relay:local -f "$tmp/apps/relay/Dockerfile" "$tmp"
    printf 'RELAY_IMAGE=p0code-relay\nRELAY_VERSION=local\nRELAY_SOURCE_REF=%s\n' "$ref" >"$tmp/image"
    sed '/^RELAY_IMAGE=/d; /^RELAY_VERSION=/d; /^RELAY_SOURCE_REF=/d' "$tmp/settings" >>"$tmp/image"
    cp "$tmp/image" .env
  fi
  if grep -qx 'RELAY_IP=relay' "$tmp/settings"; then
    compose pull router
    echo "Test the router's published ports before forwarding public 80/443 there. Keep your existing proxy running."
  fi
  if ! compose up -d --pull never --no-build; then
    compose ps -a >&2
    die "Docker could not start the relay. Check the published ports with docker compose config."
  fi
  admin() { compose exec -T relay node apps/relay/src/cli.ts "$@"; }
  # Wait for the service to initialize its database on a new volume.
  for attempt in {1..10}; do
    if users=$(admin user list 2>"$tmp/startup-error"); then break; fi
    if [[ "$attempt" == 10 ]]; then
      cat "$tmp/startup-error" >&2
      compose logs --tail=10 relay
      die "Relay startup failed. Check that ports 80 and 443 are free."
    fi
    sleep 1
  done
  if [[ "$users" == "[]" ]]; then
    echo "Create the relay user admin. Choose a password of at least 12 characters."
    compose exec relay node apps/relay/src/cli.ts user add admin </dev/tty
  fi
  echo "Checking public HTTPS. The first certificate can take a minute."
  for attempt in {1..20}; do
    if [[ $(curl -fsS --max-time 4 "https://$host/healthz" 2>/dev/null) == ok ]]; then
      echo "Ready. In Settings → Sharing & access → Self-hosted relay, enter https://$host and your relay login."
      exit 0
    fi
    sleep 3
  done
  echo "Public HTTPS did not respond. Checking the container, DNS, HTTP routing and certificate." >&2
  compose ps -a >&2
  admin doctor >&2 || true
  die "Try https://$host/healthz from outside your network. Expect 'ok'. In $dir run docker compose logs --tail=30 relay."
}
main "$@"
