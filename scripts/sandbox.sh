#!/usr/bin/env bash
# Create a standalone p0 environment on the selected Docker host.
set -euo pipefail
die() { echo "$*" >&2; exit 1; }
usage() {
  die "Usage: sandbox.sh CONTEXT create NAME PROJECT | CONTEXT link NAME https://relay.example.com | CONTEXT {status,pair,start,stop,shell,export} NAME"
}
[[ $# -ge 3 ]] || usage
context=$1
action=$2
name=$3
[[ $name =~ ^[a-z0-9][a-z0-9_-]{0,47}$ ]] || die "Use a short lowercase sandbox name."
box=p0-sandbox-$name
label=dev.p0code.sandbox
engine() {
  if [[ $context != codespace:* ]]; then
    docker --context "$context" "$@"
    return
  fi
  local workspace=${context#codespace:} tty=-T command
  [[ $workspace =~ ^[a-zA-Z0-9_-]+$ ]] || die "Supply a Codespace name."
  # Keep archives and enrollment tokens on stdin, separate from the remote Bash command.
  if [[ $1 == exec && $2 == -it ]]; then tty=-t; fi
  printf -v command '%q ' docker "$@"
  gh codespace ssh -c "$workspace" -- "$tty" "$command"
}
cli() { engine exec "$id" /home/node/.local/bin/p0 "$@"; }
ready() {
  engine exec "$id" sh -ec '
    for i in $(seq 1 90); do
      if curl -fs --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment >/dev/null; then exit 0; fi
      sleep 1
    done
    exit 1
  ' || die "Server unavailable. Check the container on $context before retrying."
}
if [[ $action == create ]]; then
  [[ $# == 4 ]] || usage
  root=$(git -C "$4" rev-parse --show-toplevel)
  commit=$(git -C "$root" rev-parse --verify HEAD)
  changes=$(git -C "$root" status --porcelain --untracked-files=normal)
  [[ -z $changes ]] ||
    die "Commit or stash local changes and untracked files before copying."
  tmp=$(mktemp -d)
  id=
  initialized=false
  cleanup() {
    rm -rf "$tmp"
    if [[ -n $id && $initialized == false ]]; then engine rm -fv "$id" >/dev/null || true; fi
  }
  trap cleanup EXIT
  git -C "$root" archive --format=tar "$commit" > "$tmp/project.tar"
  echo "Copying $root at $commit to $context / $box"
  # Fresh volume only. No host directories, forwarded keys, published ports or Docker socket.
  id=$(engine run -d --init --name "$box" --label "$label=1" --label "dev.p0code.commit=$commit" \
    --user node --workdir /home/node --volume /home/node --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 512 --memory 4g --cpus 2 \
    --env PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin \
    node:24-bookworm sh -ec '
      until test -f .initialized; do sleep 1; done
      exec p0 serve --host 127.0.0.1 --port 3773 /home/node/project
    ')
  engine exec -i "$id" sh -s < "$(dirname "$0")/install.sh"
  engine exec -i "$id" sh -ec 'mkdir project && tar -xf - -C project' < "$tmp/project.tar"
  cli project add /home/node/project --title "$name" >/dev/null
  engine exec "$id" touch .initialized
  ready
  engine update --restart unless-stopped "$id" >/dev/null
  initialized=true
  echo "Ready. Configure your provider with sandbox.sh $context shell $name, then use link and pair."
  exit 0
fi

# Resolve once, and refuse to operate on other containers even if a name is reused.
id=$(engine inspect --type container --format '{{if eq (index .Config.Labels "dev.p0code.sandbox") "1"}}{{.Id}}{{end}}' "$box")
[[ -n $id ]] || die "This is not a p0code sandbox."
case "$action" in
  link)
    [[ $# == 4 && $4 =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || usage
    ready
    if [[ -t 0 ]]; then
      read -rsp 'One-time relay enrollment token: ' token
      echo >&2
      printf '%s\n' "$token" | engine exec -i "$id" p0 relay link "$4" --token-stdin
    else
      engine exec -i "$id" p0 relay link "$4" --token-stdin
    fi ;;
  status)
    state=$(engine inspect --format '{{.State.Status}}' "$id")
    echo "$box: $state"
    if [[ $state == running ]]; then cli relay status; fi ;;
  pair) ready; cli auth pairing create --ttl 5m ;;
  start) engine start "$id" >/dev/null; ready ;;
  stop) engine stop --time 30 "$id" >/dev/null ;;
  shell) engine exec -it -w /home/node/project "$id" bash ;;
  export)
    [[ ! -t 1 ]] || die "Redirect stdout to a .tar file."
    engine exec "$id" tar -C /home/node/project -cf - . ;;
  *) usage ;;
esac
