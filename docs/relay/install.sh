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
    proxy=${RELAY_NPM_IP:-}
    if [[ -z "$proxy" && -t 1 ]]; then
      ask proxy "Sharing an IP with Nginx Proxy Manager? Enter its LAN IPv4 address or leave blank for direct access"
    fi
    if [[ -n "$proxy" ]]; then
      [[ "$proxy" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && "$proxy" != 127.* ]] || die "Use the NPM host's LAN IPv4 address."
      [[ ! -e docker-compose.override.yml ]] || die "Choose a directory without a Compose override."
      echo "Relay traffic will go to Docker. Other sites will go to NPM on $proxy:80/443."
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
    fi
  fi
  host=$(sed -n 's/^RELAY_HOST=//p' .env)
  [[ -n "$host" ]] || die "Missing RELAY_HOST in $dir/.env"
  # Shell variables override .env in Compose. Use the normalized, persisted host for both checks and startup.
  export RELAY_HOST="$host"
  if [[ ! -f docker-compose.yml ]]; then
    curl -fsSL --retry 2 "https://raw.githubusercontent.com/p0code/p0code/$ref/docs/relay/docker-compose.yml" -o "$tmp/compose"
    mv "$tmp/compose" docker-compose.yml
  fi
  files=(-f docker-compose.yml)
  if grep -qx 'RELAY_IP=relay' .env; then
    if [[ ! -f docker-compose.override.yml ]]; then
      curl -fsSL --retry 2 "https://raw.githubusercontent.com/p0code/p0code/$ref/docs/relay/shared-ip.yml" -o "$tmp/router"
      # Keep the relay project name and its existing data volume.
      sed '/^name:/d' "$tmp/router" >docker-compose.override.yml
    fi
    files+=(-f docker-compose.override.yml)
  fi
  compose() { docker compose --env-file .env "${files[@]}" "$@"; }
  compose config -q
  if [[ "$ref" != main ]] || grep -qx "RELAY_IMAGE=p0code-relay" .env || ! compose pull relay; then
    echo "Building the relay from source."
    curl -fsSL --retry 2 "https://codeload.github.com/p0code/p0code/tar.gz/$ref" -o "$tmp/source.tar.gz"
    tar -C "$tmp" -xzf "$tmp/source.tar.gz" --strip-components=1
    docker build -t p0code-relay:local -f "$tmp/apps/relay/Dockerfile" "$tmp"
    printf 'RELAY_IMAGE=p0code-relay\nRELAY_VERSION=local\n' >"$tmp/image"
    sed '/^RELAY_IMAGE=/d; /^RELAY_VERSION=/d' .env >>"$tmp/image"
    cp "$tmp/image" .env
  fi
  if grep -qx 'RELAY_IP=relay' .env; then
    compose pull router
    echo "Test this host on 8080/8443 before forwarding public 80/443 there. Leave NPM on 80/443."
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
