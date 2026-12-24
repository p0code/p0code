#!/bin/sh

main() {
  set -eu

  usage() {
    echo 'Usage: sudo sh install.sh [--version RELEASE_TAG | /path/to/p0s-linux-binary]'
    echo 'Installs Docker and Caddy if missing, backs up an existing install, and starts p0server.'
  }
  fail() { echo "p0server install: $*" >&2; exit 1; }
  case "${1:-}" in -h|--help) usage; exit 0 ;; esac
  [ "$(id -u)" -eq 0 ] || fail 'Run this installer as root (sudo sh install.sh).'
  [ "$(uname -s)" = Linux ] || fail 'A Linux host with systemd is required.'
  [ -d /run/systemd/system ] || fail 'systemd must be running. Use a VPS booted with systemd.'
  command -v flock >/dev/null || fail 'Install util-linux (flock) first.'
  exec 9>/run/p0server-install.lock
  flock -w 120 9 || fail 'Another p0server installer is running.'

  version=latest
  binary=
  case "$#" in
    0) ;;
    1) [ -f "$1" ] || fail 'Expected a local binary, or --version RELEASE_TAG.'; binary=$(realpath "$1") ;;
    2) [ "$1" = --version ] || fail 'Use --version RELEASE_TAG.'; version=$2 ;;
    *) usage >&2; exit 2 ;;
  esac
  case "$version" in ''|*[!A-Za-z0-9._-]*) fail 'Invalid release tag.' ;; esac
  work=$(mktemp -d)
  backup=
  restart_service=false
  had_service=false
  replaced=false
  updater_replaced=false
  had_updater=false
  updater_assets=true
  probing=false
  caddy_changed=false
  created_snippet=false
  cleanup() {
    status=$?
    set +e
    trap - EXIT HUP INT TERM
    if [ "$probing" = true ]; then cp -p "$work/snippet" "$snippet"; fi
    if [ "$status" -ne 0 ]; then
      if [ "$replaced" = true ]; then
        if [ "$had_service" = false ]; then
          systemctl disable --now p0server.service || true
        else
          systemctl stop p0server.service || true
        fi
      fi
      if [ "$created_snippet" = true ] && [ -z "$backup" ]; then rm -f "$snippet"; fi
      if [ "$caddy_changed" = true ]; then
        cp -p "$work/Caddyfile" /etc/caddy/Caddyfile
        systemctl reload caddy || true
      fi
    fi
    if [ "$status" -ne 0 ] && [ -n "$backup" ]; then
      if [ "$replaced" = true ]; then
        if [ -f "$backup/p0s" ]; then
          install -m 0755 "$backup/p0s" /usr/local/bin/p0s.new && mv -f /usr/local/bin/p0s.new /usr/local/bin/p0s
        else
          rm -f /usr/local/bin/p0s
        fi
        if [ -f "$backup/p0server.service" ]; then
          cp -p "$backup/p0server.service" /etc/systemd/system/p0server.service
        else
          rm -f /etc/systemd/system/p0server.service
        fi
        systemctl daemon-reload || true
      fi
      echo "Install failed. Previous binary/unit restored when available. Backup kept at $backup; check journalctl -u p0server -n 80 --no-pager." >&2
    elif [ "$status" -ne 0 ] && [ "$replaced" = true ]; then
      rm -f /usr/local/bin/p0s /etc/systemd/system/p0server.service
      systemctl daemon-reload || true
      echo 'First install failed. p0server was stopped and disabled, and the new binary/unit removed; no previous install was available to restore. Check journalctl -u p0server -n 80 --no-pager and rerun the installer after fixing the issue.' >&2
    fi
    if [ "$status" -ne 0 ] && [ "$updater_replaced" = true ]; then
      systemctl disable --now p0server-update.path || true
      for name in install.sh p0server-update.path p0server-update.service; do
        if [ "$name" = install.sh ]; then destination=/usr/local/lib/p0server/$name; else destination=/etc/systemd/system/$name; fi
        if [ -n "$backup" ] && [ -f "$backup/$name" ]; then
          cp -p "$backup/$name" "$destination.new" && mv -f "$destination.new" "$destination"
        else
          rm -f "$destination"
        fi
      done
      systemctl daemon-reload || true
      if [ "$had_updater" = true ]; then
        systemctl reset-failed p0server-update.path p0server-update.service || true
        systemctl enable --now p0server-update.path || true
      fi
    fi
    if [ "$status" -ne 0 ] && [ -n "$backup" ] && [ "$restart_service" = true ]; then
      systemctl restart p0server.service || true
    fi
    rm -rf "$work"
    exit "$status"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' HUP TERM
  if [ -n "$binary" ]; then
    assets=$(dirname "$(realpath "$0")")
    unit=$assets/p0server.service
    [ -f "$unit" ] || fail 'Local installs need p0server.service beside install.sh.'
  else
    command -v curl >/dev/null || fail 'Install curl and ca-certificates first: apt-get update && apt-get install -y curl ca-certificates'
    case "$(uname -m)" in
      x86_64) arch=amd64 ;;
      aarch64|arm64) arch=arm64 ;;
      *) fail 'Supported architectures: amd64 and arm64.' ;;
    esac
    releases=https://github.com/p0code/p0code/releases
    automatic=false
    if [ "$version" = latest ]; then
      automatic=true
      resolved=$(curl --fail --silent --show-error --location --connect-timeout 10 --max-time 30 --retry 2 --retry-max-time 45 --output /dev/null --write-out '%{url_effective}' "$releases/latest")
      version=${resolved##*/}
    fi
    if [ "$version" != latest ] && { [ "${P0S_UPDATE_ONLY:-0}" = 1 ] || [ "$automatic" = true ]; }; then
      if [ -x /usr/local/bin/p0s ]; then
        installed=$(/usr/local/bin/p0s --version 2>/dev/null | sed -n 's/^p0s //p')
        case "$installed" in
          [0-9]*.[0-9]*.[0-9]*)
            target=$(printf '%s' "${version#v}" | sed 's/-/~/g')
            newest=$(printf '%s\n%s\n' "$installed" "${version#v}" | sed 's/-/~/g' | sort -V | tail -1)
            [ "$newest" = "$target" ] || fail "Installed p0s $installed is newer than $version. Keep your current release, or choose an explicit --version TAG to downgrade."
            ;;
        esac
      fi
    fi
    asset=p0s-linux-$arch.tar.gz
    echo "Downloading p0server $version ($arch)…"
    for file in "$asset" "$asset.sha256"; do
      curl --fail --silent --show-error --location --connect-timeout 10 --max-time 30 --retry 2 --retry-max-time 45 "$releases/download/$version/$file" -o "$work/$file" || fail "Release $version has no downloadable $file. Choose a release containing p0s assets with --version TAG."
    done
    [ "$(awk -v name="$asset" 'NF == 2 && $2 == name && length($1) == 64 && $1 !~ /[^0-9a-f]/ {n++} END {print n+0}' "$work/$asset.sha256")" = 1 ] || fail 'Release checksum must name the downloaded archive.'
    (cd "$work" && sha256sum --check "$asset.sha256") || fail 'Checksum verification failed; nothing was installed.'
    tar -xzf "$work/$asset" -C "$work" p0s p0server.service || fail 'Release archive is missing p0s or p0server.service.'
    tar -tzf "$work/$asset" > "$work/members"
    if grep -qx p0server-update.path "$work/members" && grep -qx p0server-update.service "$work/members"; then
      tar -xzf "$work/$asset" -C "$work" install.sh p0server-update.path p0server-update.service || fail 'Release archive has incomplete updater assets.'
    else
      if grep -qx p0server-update.path "$work/members" || grep -qx p0server-update.service "$work/members"; then
        fail 'Release archive has incomplete updater units.'
      fi
      [ "${P0S_UPDATE_ONLY:-0}" != 1 ] || fail 'This release predates remote updates. Install it manually with --version TAG.'
      updater_assets=false
      echo 'This release predates updates from p0code. Remote updates will be disabled; rerun a newer installer to enable them again.'
    fi
    assets=$work
    binary=$work/p0s
    unit=$work/p0server.service
    for path in "$binary" "$unit"; do
      [ -f "$path" ] && [ ! -L "$path" ] || fail 'Release binary and service unit must be regular files.'
    done
    [ "$("$binary" --version)" = "p0s ${version#v}" ] || fail 'Release archive contains a different p0server version; nothing was installed.'
  fi

  if [ "$updater_assets" = true ]; then
    for name in install.sh p0server-update.path p0server-update.service; do
      [ -f "$assets/$name" ] && [ ! -L "$assets/$name" ] || fail "Installer assets need $name beside install.sh."
    done
  fi
  command -v curl >/dev/null || fail 'Install curl and ca-certificates first.'
  for dependency in docker caddy; do
    if ! command -v "$dependency" >/dev/null; then
      command -v apt-get >/dev/null || fail "Install $dependency first. Automatic dependency setup supports Ubuntu/Debian."
      if [ "$dependency" = docker ]; then package=docker.io; else package=caddy; fi
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y "$package"
    fi
  done
  # Uploaded projects build with BuildKit, which Ubuntu's docker.io only suggests.
  if ! docker buildx version >/dev/null 2>&1; then
    buildx=
    for pair in docker.io:docker-buildx docker-ce:docker-buildx-plugin; do
      if dpkg-query -W -f='${Status}\n' "${pair%%:*}" 2>/dev/null | grep -q ' installed$'; then buildx=${pair#*:}; fi
    done
    # Only the download is time-limited: interrupting dpkg would leave it half configured.
    # NEEDRESTART_SUSPEND keeps apt from restarting Docker and the running apps.
    if [ -n "$buildx" ] && { timeout 40 apt-get update || true; } &&
      timeout 40 apt-get install -y --no-remove --download-only "$buildx" &&
      NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove --no-download "$buildx"; then
      echo "Installed $buildx."
    else
      echo "Could not install Docker's buildx plugin. Apps from images work, but projects sent from p0code will not build until you install ${buildx:-docker-buildx}." >&2
    fi
  fi
  systemctl enable --now docker caddy
  getent group p0server >/dev/null || groupadd --system p0server
  id p0server >/dev/null 2>&1 || useradd --system --gid p0server --home-dir /var/lib/p0server --shell /usr/sbin/nologin p0server
  getent group docker >/dev/null || fail 'Docker must provide a docker group with access to its socket.'
  usermod -aG docker p0server
  for file in state.json state.lock serve.lock; do
    path=/var/lib/p0server/$file
    if [ -e "$path" ] && [ "$(stat -c %u "$path")" != "$(id -u p0server)" ]; then
      fail "$path is owned by another user. Stop p0server, run sudo chown -R p0server:p0server /var/lib/p0server, then rerun this installer."
    fi
  done
  install -d -m 0700 -o p0server -g p0server /var/lib/p0server
  mkdir -p /etc/caddy/conf.d
  snippet=/etc/caddy/conf.d/p0server.caddy
  [ ! -L "$snippet" ] || fail "Expected a regular Caddy snippet at $snippet"
  [ ! -e "$snippet" ] || [ -f "$snippet" ] || fail "Expected a regular Caddy snippet at $snippet"

  systemctl is-enabled --quiet p0server-update.path 2>/dev/null && had_updater=true
  systemctl cat p0server.service >/dev/null 2>&1 && had_service=true
  previous_state=$(systemctl show p0server.service --property=ActiveState --value)
  if [ "$previous_state" != inactive ]; then restart_service=true; fi
  if [ "$had_service" = true ] || [ -e /usr/local/bin/p0s ] || [ -e /var/lib/p0server/state.json ]; then
    install -d -m 0700 /var/backups/p0server
    backup=$(mktemp -d /var/backups/p0server/"$(date -u +%Y%m%dT%H%M%SZ)".XXXXXX)
    if [ "$restart_service" = true ]; then systemctl stop p0server.service; fi
    for name in state.json state.lock serve.lock; do
      path=/var/lib/p0server/$name
      if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then
        fail "Expected a regular state file at $path."
      fi
    done
    # Lock and read private state as its owner, under a timeout, never with root's read rights.
    if [ -f /var/lib/p0server/state.json ]; then
      runuser -u p0server -- timeout 30 flock -w 25 /var/lib/p0server/state.lock cat /var/lib/p0server/state.json > "$backup/state.json"
    else
      runuser -u p0server -- timeout 30 flock -w 25 /var/lib/p0server/state.lock true
    fi
    for file in /usr/local/bin/p0s /etc/systemd/system/p0server.service /usr/local/lib/p0server/install.sh /etc/systemd/system/p0server-update.path /etc/systemd/system/p0server-update.service "$snippet" /etc/caddy/Caddyfile; do
      if [ -f "$file" ]; then cp -p "$file" "$backup/$(basename "$file")"; fi
    done
    echo "Backup: $backup (contains secrets; keep it private)."
  fi
  if [ ! -e "$snippet" ]; then created_snippet=true; fi
  if [ ! -s "$snippet" ]; then printf '# Managed by p0server\n' > "$snippet"; fi
  chown p0server:p0server "$snippet"
  chmod 0644 "$snippet"
  sed '/^# p0server installer probe begin$/,/^# p0server installer probe end$/d' "$snippet" > "$work/clean-snippet"
  cat "$work/clean-snippet" > "$snippet"
  # Adapt a temporary marker so relative, nested and wildcard imports work too.
  cp -p "$snippet" "$work/snippet"
  probing=true
  printf '\n# p0server installer probe begin\nhttp://p0server-import-check.invalid {\n respond "p0server-import-check"\n}\n# p0server installer probe end\n' >> "$snippet"
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile > "$work/adapted.json" || fail 'Caddyfile could not be adapted. Check its imports and existing site definitions.'
  cp -p "$work/snippet" "$snippet"
  probing=false
  cp -p /etc/caddy/Caddyfile "$work/Caddyfile"
  if ! grep -Fq '"p0server-import-check.invalid"' "$work/adapted.json"; then
    caddy_changed=true
    printf '\nimport /etc/caddy/conf.d/*.caddy\n' >> /etc/caddy/Caddyfile
  fi
  if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile; then
    cp -p "$work/Caddyfile" /etc/caddy/Caddyfile
    fail 'Caddy configuration is invalid. Restored the original Caddyfile; check its imports before retrying.'
  fi
  systemctl reload caddy
  replaced=true
  install -m 0755 "$binary" /usr/local/bin/p0s.new
  mv -f /usr/local/bin/p0s.new /usr/local/bin/p0s
  install -m 0644 "$unit" /etc/systemd/system/p0server.service
  install -d -m 0755 -o root -g root /usr/local/lib/p0server
  install -d -m 2750 -o root -g p0server /var/lib/p0server-updater
  updater_replaced=true
  if [ "$updater_assets" = false ]; then systemctl disable --now p0server-update.path || true; fi
  for name in install.sh p0server-update.path p0server-update.service; do
    if [ "$name" = install.sh ]; then destination=/usr/local/lib/p0server/$name; else destination=/etc/systemd/system/$name; fi
    if [ "$updater_assets" = true ]; then
      install -m 0644 -o root -g root "$assets/$name" "$destination.new"
      mv -f "$destination.new" "$destination"
    else
      rm -f "$destination"
    fi
  done
  systemctl daemon-reload
  if [ "$had_service" = false ]; then systemctl enable p0server.service; fi
  if [ "$had_service" = false ] || [ "$restart_service" = true ]; then
    systemctl restart p0server.service || fail 'Could not start p0server. Check journalctl -u p0server -n 80 --no-pager.'
    if ! curl --fail --silent --connect-timeout 2 --max-time 5 --retry 90 --retry-max-time 90 --retry-connrefused --retry-delay 1 http://127.0.0.1:3780/login -o /dev/null; then
      fail 'p0server did not become ready within 90 seconds. Check journalctl -u p0server -n 80 --no-pager.'
    fi
  else
    echo 'p0server was stopped before the upgrade and has been left stopped. Start it when ready: sudo systemctl start p0server'
  fi
  if [ "$updater_assets" = true ]; then
    systemctl reset-failed p0server-update.path p0server-update.service || true
    systemctl enable --now p0server-update.path
  fi
  if [ -n "$backup" ] && [ -f "$backup/state.json" ] && grep -Eq '"base-domain"[[:space:]]*:[[:space:]]*"[^"]+"' "$backup/state.json"; then
    echo 'p0server upgraded. Existing configuration, credentials and apps were kept.'
    echo 'Panel sign-in: sudo -u p0server p0s pair'
    echo 'Link p0code: sudo -u p0server p0s connect'
    return
  fi
  cat <<'NEXT'
p0server is installed. To finish setup, start it if needed:
  sudo systemctl start p0server
Point *.apps.example.com at this VPS, open TCP 80/443 in the VPS firewall,
and substitute your domain in these commands:
  sudo -u p0server p0s config set base-domain apps.example.com
  sudo -u p0server p0s config set tls on
  sudo -u p0server p0s config set admin-subdomain deploy
  sudo -u p0server p0s pair
Then open the printed panel URL and enter the one-time code.
To link p0code: sudo -u p0server p0s connect
To upgrade: rerun this installer. Existing configuration and apps are kept.
NEXT
}

main "$@"
