#!/usr/bin/env bash
# Lets a relay operator update an official Docker Compose relay from Review updates in p0code.
# Run it as root on the relay host (Linux with systemd), in the relay directory:
#
#   sudo bash compose-updater.sh enable    turn updates from p0code on
#   sudo bash compose-updater.sh disable   turn them off again
#
# The relay container only leaves a file naming a release. This script, started by systemd, treats
# that file as untrusted, and only ever moves the relay to a newer official release image.
# Guide: docs/user/relay-compose-updates.md
set -euo pipefail
umask 022
export LC_ALL=C
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
unset DOCKER_HOST DOCKER_CONTEXT

IMAGE=ghcr.io/p0code/p0code-relay
RAW=https://raw.githubusercontent.com/p0code/p0code
UNITS=/etc/systemd/system
UNIT=p0code-relay-compose-update
# Root-owned. Only shared/ is mounted into the relay: requests/ writable, status/ read-only.
STATE=/var/lib/p0code-relay-compose
REQUEST="$STATE/shared/requests/update-request.json"
STATUS="$STATE/shared/status/status.json"
NUMBER='(0|[1-9][0-9]*)'
RELEASE="$NUMBER\\.$NUMBER\\.$NUMBER(-[0-9A-Za-z]+(\\.[0-9A-Za-z]+)*)?"
LOGS="Check journalctl -u $UNIT on the relay host."
dir=""
official=""

say() { printf '==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

compose() { # compose VERSION ARGS...; an empty VERSION uses the one saved in .env
  local version=$1
  shift
  # Variables from the caller's shell would win over the saved settings.
  env -i PATH="$PATH" HOME="${HOME:-/root}" ${version:+RELAY_VERSION="v$version"} \
    docker compose -p p0code-relay --project-directory "$dir" --env-file "$dir/.env" \
    -f "$dir/docker-compose.yaml" "$@"
}

is_release() { [[ ${#1} -le 128 && $1 =~ ^$RELEASE$ ]]; }

newer() { # newer A B; sort -V puts "~" before the end of a version, like a semver prerelease
  local a=${1/-/\~} b=${2/-/\~}
  [[ "$a" != "$b" && "$(printf '%s\n' "$a" "$b" | sort -V | tail -n 1)" == "$a" ]]
}

# The release .env pins, or nothing for latest, another image or a build.
installed_release() {
  local version
  version=$(compose "" config --images | sed -n "s|^$IMAGE:v||p") || return 1
  ! is_release "$version" || printf '%s' "$version"
}

check_files() {
  local path
  for path in "$dir" "$dir/.env" "$dir/docker-compose.yaml"; do
    [[ -e "$path" && ! -L "$path" ]] || die "$path is missing or a link."
    [[ -z "$(find "$path" -prune \( -perm -020 -o -perm -002 \))" ]] ||
      die "Other users can change $path. Run: chmod go-w $path"
  done
}

# The image and Compose files the relay container was really created from.
running_relay() {
  local id
  id=$(docker ps -q --filter label=com.docker.compose.project=p0code-relay \
    --filter label=com.docker.compose.service=relay)
  [[ "$id" =~ ^[0-9a-f]+$ ]] || return 1
  docker inspect -f '{{.Config.Image}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$id"
}

# Starts one release from an image that is already here, and waits until it is healthy.
start() {
  compose "$1" up -d --no-build --pull never --no-deps --wait --wait-timeout 90 relay >&2 &&
    [[ "$(compose "$1" exec -T relay cat /app/VERSION)" == "$1" ]]
}

save_setting() { # save_setting KEY VALUE; an empty VALUE removes it
  local new
  new=$(mktemp "$dir/.env.XXXXXX") || return 1
  # cp -p keeps the owner and mode of .env.
  if cp -p "$dir/.env" "$new" &&
    awk -v key="$1=" 'index($0, key) != 1' "$dir/.env" >"$new" &&
    { [[ -z "$2" ]] || printf '%s=%s\n' "$1" "$2" >>"$new"; } &&
    mv -f "$new" "$dir/.env"; then
    return 0
  fi
  rm -f -- "${new:?}"
  return 1
}

write_status() { # write_status ID STATE TARGET [ERROR]; callers pass text that needs no escaping
  local error=""
  [[ -z "${4:-}" ]] || error=$(printf ',"error":"%s"' "$4")
  printf '{"id":"%s","state":"%s","target":"%s"%s}\n' "$1" "$2" "$3" "$error" >"$STATUS.new"
  mv -f "$STATUS.new" "$STATUS"
}

# systemd starts the updater again for as long as a request exists, whatever kind of file it is.
clear_request() { rm -rf -- "${REQUEST:?}"; }

load_dir() {
  [[ -f "$STATE/dir" ]] || die "Updates from p0code are not turned on for this relay."
  dir=$(cat "$STATE/dir")
}

fail() { # fail ID TARGET ERROR
  write_status "$1" failed "$2" "$3"
  clear_request
  exit 0
}

apply() {
  local raw="" id target installed running
  load_dir
  # A second link in a root-only folder, so the relay cannot swap the file between check and read.
  local link="$STATE/request"
  rm -f -- "${link:?}"
  if ln -P "$REQUEST" "$link" && [[ -f "$link" && ! -L "$link" ]]; then
    raw=$(head -c 512 "$link" | tr -d '\0')
  fi
  rm -f -- "${link:?}"
  local pattern="^\\{\"id\":\"([0-9a-f-]{36})\",\"version\":\"($RELEASE)\"\\}\$"
  [[ "$raw" =~ $pattern ]] || fail "" "" "Invalid update request."
  id=${BASH_REMATCH[1]}
  target=${BASH_REMATCH[2]}
  is_release "$target" || fail "" "" "Invalid update request."
  write_status "$id" running "$target"

  local changed="This relay is no longer the official Compose setup, so it was not changed. $LOGS"
  (check_files) || fail "$id" "$target" "$changed"
  cmp "$STATE/docker-compose.yaml" "$dir/docker-compose.yaml" >&2 || fail "$id" "$target" "$changed"
  installed=$(installed_release) || installed=""
  [[ -n "$installed" ]] || fail "$id" "$target" "$changed"
  newer "$target" "$installed" ||
    fail "$id" "$target" "$target is not newer than the installed relay."
  # The target itself is already running when the host lost power halfway through an update.
  running=$(running_relay) || running=""
  case "$running" in
    "$IMAGE:v$installed|$dir/docker-compose.yaml" | "$IMAGE:v$target|$dir/docker-compose.yaml") ;;
    *)
      echo "Unexpected relay container: ${running:-none}" >&2
      fail "$id" "$target" "$changed"
      ;;
  esac

  say "Updating the relay from $installed to $target"
  compose "$target" pull relay >&2 ||
    fail "$id" "$target" "The release image could not be downloaded. The relay was not changed. $LOGS"
  # .env keeps the old release until the new one is healthy, so it always names the way back.
  if start "$target" && save_setting RELAY_VERSION "v$target"; then
    write_status "$id" "done" "$target"
    clear_request
    return
  fi
  compose "$target" logs --tail 30 relay >&2 || true
  say "Going back to $installed"
  if start "$installed"; then
    fail "$id" "$target" "The new release did not start, so the relay went back to $installed. $LOGS"
  fi
  fail "$id" "$target" "The new release did not start, and neither did $installed. $LOGS"
}

# ExecStopPost: settles an update that was killed or timed out.
finish() {
  [[ "${SERVICE_RESULT:-}" != success ]] || return 0
  local installed id target pattern
  load_dir
  pattern="\"id\":\"([0-9a-f-]*)\",\"state\":\"running\",\"target\":\"($RELEASE)\""
  if [[ "$(cat "$STATUS" 2>/dev/null)" =~ $pattern ]]; then
    id=${BASH_REMATCH[1]}
    target=${BASH_REMATCH[2]}
    installed=$(installed_release) || installed=""
    if [[ -z "$installed" ]] || ! start "$installed"; then
      fail "$id" "$target" "The update was interrupted and the relay may be down. $LOGS"
    fi
    [[ "$installed" == "$target" ]] ||
      fail "$id" "$target" "The update was interrupted, so the relay went back to $installed. $LOGS"
    write_status "$id" "done" "$target"
  fi
  clear_request
}

disable() {
  load_dir
  systemctl disable --now "$UNIT.path" || true
  systemctl stop "$UNIT.service" || true
  rm -f -- "${UNITS:?}/${UNIT:?}.path" "${UNITS:?}/${UNIT:?}.service"
  rm -f -- "${STATE:?}/shared/status/enabled"
  systemctl daemon-reload
  # Recreates the relay without the mounts, on the release it already runs.
  if save_setting RELAY_UPDATER_DIR "" &&
    compose "" up -d --no-build --pull never --no-deps relay; then
    rm -rf -- "${STATE:?}"
    say "Updates from p0code are off. Update this relay on its host."
  else
    die "Updates are off, but the relay was not restarted. Remove RELAY_UPDATER_DIR from $dir/.env and run docker compose up -d there."
  fi
}

enable() {
  [[ "$(uname -s)" == Linux && -d "$UNITS" ]] && command -v systemctl >/dev/null ||
    die "This needs Linux with systemd. Update the relay on its host instead."
  [[ -f "$0" ]] || die "Download this script to a file first."
  dir=$(pwd -P)
  check_files
  local installed
  installed=$(installed_release) || die "Docker Compose could not read the relay settings in $dir."
  [[ -n "$installed" ]] ||
    die "Pin an official release first: set RELAY_VERSION=v1.2.3 in $dir/.env and leave RELAY_IMAGE unset."
  [[ "$(running_relay)" == "$IMAGE:v$installed|$dir/docker-compose.yaml" ]] ||
    die "The running relay does not match $dir. Run docker compose up -d there, without override files."
  [[ "$(compose "" exec -T relay cat /app/VERSION)" == "$installed" ]] ||
    die "The relay image is not the official v$installed release. Run docker compose pull relay."

  official=$(mktemp)
  trap 'rm -f -- "${official:?}"' EXIT
  curl -fsSL --retry 2 "$RAW/v$installed/docs/relay/docker-compose.yaml" -o "$official"
  grep -q RELAY_UPDATER_DIR "$official" || die "v$installed is too old for updates from p0code."
  cmp "$official" "$dir/docker-compose.yaml" >&2 ||
    die "docker-compose.yaml is not the one from v$installed. Relays with their own Compose file update on their host."

  systemctl stop "$UNIT.path" "$UNIT.service" 2>/dev/null || true
  install -d -m 755 "$STATE" "$STATE/shared" "$STATE/shared/status"
  install -d -m 700 "$STATE/shared/requests"
  clear_request
  [[ "$0" -ef "$STATE/compose-updater.sh" ]] || install -m 755 "$0" "$STATE/compose-updater.sh"
  install -m 644 "$official" "$STATE/docker-compose.yaml"
  printf '%s\n' "$dir" >"$STATE/dir"
  : >"$STATE/shared/status/enabled"
  cat >"$UNITS/$UNIT.path" <<EOF
[Unit]
Description=Watch for a p0code relay update request

[Path]
PathExists=$REQUEST

[Install]
WantedBy=multi-user.target
EOF
  # Both timeouts together stay under the 14 minutes p0code waits for a result.
  cat >"$UNITS/$UNIT.service" <<EOF
[Unit]
Description=Update the p0code relay in Docker Compose to an official release
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $STATE/compose-updater.sh apply
ExecStopPost=/bin/bash $STATE/compose-updater.sh finish
TimeoutStartSec=9min
TimeoutStopSec=3min
PrivateTmp=true
NoNewPrivileges=true
EOF
  if systemctl daemon-reload && systemctl enable --now "$UNIT.path" &&
    save_setting RELAY_UPDATER_DIR "$STATE/shared" && start "$installed" &&
    compose "" exec -T relay test -f /updater/status/enabled; then
    say "Updates from p0code are on for the relay in $dir"
    return
  fi
  say "The relay could not use the updater. Turning it off again."
  disable
  exit 1
}

[[ "$(id -u)" == 0 ]] || die "Run this as root (sudo)."
case "${1:-}" in
  enable | disable | apply | finish)
    [[ $# == 1 ]] || die "$1 takes no arguments."
    "$1"
    ;;
  *) die "Usage: compose-updater.sh enable|disable" ;;
esac
