#!/usr/bin/env bash
# Create and manage standalone p0 environments on the selected Docker host.
set -euo pipefail
die() { echo "$*" >&2; exit 1; }
usage() {
  cat >&2 <<'EOF'
Usage:
  sandbox.sh CONTEXT list
  sandbox.sh CONTEXT create NAME PROJECT
  sandbox.sh CONTEXT link NAME https://relay.example.com
  sandbox.sh CONTEXT logs NAME [--tail N] [-f|--follow]
  sandbox.sh CONTEXT remove NAME [--yes] [--skip-unlink]
  sandbox.sh CONTEXT {status,pair,start,stop,shell,export,unlink} NAME
EOF
  exit 1
}
[[ $# -ge 2 ]] || usage
context=$1
action=$2
[[ -n $context ]] || usage
label=dev.p0code.sandbox
engine_io() {
  if [[ $context != codespace:* ]]; then
    docker --context "$context" "$@"
    # A bare return inside an EXIT trap can report the original failure instead of Docker’s status.
    return "$?"
  fi
  local workspace=${context#codespace:} tty=-T command
  [[ $workspace =~ ^[a-zA-Z0-9_-]+$ ]] || die "Supply a Codespace name."
  # Keep archives and enrollment tokens on stdin, separate from the remote Bash command.
  if [[ ${1:-} == exec && ${2:-} == -it ]]; then tty=-t; fi
  printf -v command '%q ' docker "$@"
  gh codespace ssh -c "$workspace" -- "$tty" "$command"
}
# Detach stdin by default so helper calls (inspect, ready, etc.) never consume piped tokens.
engine() { engine_io "$@" </dev/null; }
if [[ $action == list ]]; then
  [[ $# == 2 ]] || usage
  rows=$(engine ps -a --filter "label=$label=1" --format '{{.Names}}|{{.State}}|{{.Status}}|{{.Label "dev.p0code.commit"}}')
  if [[ -z $rows ]]; then
    echo "No p0code sandboxes on $context."
    exit 0
  fi
  printf '%-20s %-10s %-24s %s\n' NAME STATE STATUS COMMIT
  while IFS='|' read -r cname state status commit; do
    cname=${cname#/}
    short=${cname#p0-sandbox-}
    if [[ -n $commit ]]; then
      commit=${commit:0:12}
    else
      commit=-
    fi
    printf '%-20s %-10s %-24s %s\n' "$short" "$state" "$status" "$commit"
  done <<< "$rows"
  exit 0
fi
[[ $# -ge 3 ]] || usage
name=$3
[[ $name =~ ^[a-z0-9][a-z0-9_-]{0,47}$ ]] || die "Use a short lowercase sandbox name."
box=p0-sandbox-$name
cli() { engine exec "$id" /home/node/.local/bin/p0 "$@"; }
cli_stdin() { engine_io exec -i "$id" /home/node/.local/bin/p0 "$@"; }
container_state() { engine inspect --format '{{.State.Status}}' "$id"; }
server_ready_once() {
  engine exec "$id" curl -fs --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment >/dev/null 2>&1
}
ready() {
  local state
  state=$(container_state)
  if [[ $state != running ]]; then
    die "Sandbox '$name' is $state (not running). Run 'sandbox.sh $context start $name' or 'sandbox.sh $context logs $name'."
  fi
  engine exec "$id" sh -ec '
    for i in $(seq 1 90); do
      if curl -fs --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment >/dev/null; then exit 0; fi
      sleep 1
    done
    exit 1
  ' || die "Server unavailable. Run 'sandbox.sh $context logs $name' to inspect container logs."
}
generate_attempt_id() {
  local token=
  if [[ -r /dev/urandom ]]; then
    token=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \t\n')
  fi
  if [[ -z $token ]]; then
    token="pid-$$-$(date +%s)-$RANDOM-$RANDOM"
  fi
  printf '%s\n' "$token"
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
  create_attempt=$(generate_attempt_id)
  create_attempted=false
  initialized=false
  cleanup() {
    local rc=$?
    rm -rf "$tmp"
    if [[ $initialized == false ]]; then
      if [[ -z $id && $create_attempted == true && -n $create_attempt ]]; then
        local meta= found_sandbox= found_attempt= found_id= extra=
        meta=$(engine inspect --type container \
          --format '{{index .Config.Labels "dev.p0code.sandbox"}}|{{index .Config.Labels "dev.p0code.create-attempt"}}|{{.Id}}' \
          "$box" 2>/dev/null) || meta=
        if [[ -n $meta ]]; then
          IFS='|' read -r found_sandbox found_attempt found_id extra <<< "$meta" || true
          if [[ $found_sandbox == 1 && $found_attempt == "$create_attempt" && -n $found_id && -z $extra ]]; then
            id=$found_id
          fi
        fi
      fi
      if [[ -n $id ]]; then
        if [[ $rc != 0 ]]; then
          local logs_out=
          if logs_out=$(engine logs --tail 40 "$id" 2>&1); then
            if [[ -n $logs_out ]]; then
              echo "Recent container logs before cleanup:" >&2
              printf '%s\n' "$logs_out" >&2
            fi
          fi
        fi
        if ! engine rm -fv "$id" >/dev/null 2>&1; then
          echo "Warning: failed to remove failed sandbox container $id ($box)." >&2
        fi
      fi
    fi
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  git -C "$root" archive --format=tar "$commit" > "$tmp/project.tar"
  echo "Copying $root at $commit to $context / $box"
  # Fresh volume only. No host directories, forwarded keys, published ports or Docker socket.
  # Create and start separately with a unique attempt label so cleanup removes only this attempt.
  create_attempted=true
  created_id=$(engine create --init --name "$box" --label "$label=1" \
    --label "dev.p0code.commit=$commit" --label "dev.p0code.create-attempt=$create_attempt" \
    --user node --workdir /home/node --volume /home/node --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 512 --memory 4g --cpus 2 \
    --env PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin \
    node:24-bookworm sh -ec '
      until test -f .initialized; do sleep 1; done
      exec p0 serve --host 127.0.0.1 --port 3773 /home/node/project
    ')
  [[ -n $created_id ]] || die "Docker did not return a container ID for '$box'."
  id=$created_id
  engine start "$id" >/dev/null
  engine_io exec -i "$id" sh -s < "$(dirname "$0")/install.sh"
  engine_io exec -i "$id" sh -ec 'mkdir project && tar -xf - -C project' < "$tmp/project.tar"
  cli project add /home/node/project --title "$name" >/dev/null
  engine exec "$id" touch .initialized
  ready
  engine update --restart unless-stopped "$id" >/dev/null
  initialized=true
  echo "Ready. Configure your provider with sandbox.sh $context shell $name, then use link and pair."
  exit 0
fi

case "$action" in
  unlink|status|pair|start|stop|shell|export) [[ $# == 3 ]] || usage ;;
  link)
    relay_url_re='^https://[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(:[0-9]+)?/?$'
    [[ $# == 4 && $4 =~ $relay_url_re ]] || usage
    relay_url=$4 ;;
  logs)
    tail=100
    follow=false
    shift 3
    while [[ $# -gt 0 ]]; do
      case "$1" in
        -f|--follow) follow=true; shift ;;
        --tail)
          [[ $# -ge 2 ]] || usage
          tail=$2
          shift 2 ;;
        --tail=*)
          tail=${1#--tail=}
          shift ;;
        *) usage ;;
      esac
    done
    tail_re='^(all|[0-9]+)$'
    [[ $tail =~ $tail_re ]] || die "Invalid --tail value: $tail" ;;
  remove)
    yes=false
    skip_unlink=false
    shift 3
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --yes|-y) yes=true; shift ;;
        --skip-unlink) skip_unlink=true; shift ;;
        *) usage ;;
      esac
    done ;;
  *) usage ;;
esac

# Resolve once, and refuse to operate on other containers even if a name is reused.
resolve_sandbox() {
  local out status=0
  out=$(engine inspect --type container --format '{{if eq (index .Config.Labels "dev.p0code.sandbox") "1"}}{{.Id}}{{end}}' "$box" 2>&1) || status=$?
  if [[ $status != 0 ]]; then
    if [[ $out == *"No such container"* || $out == *"No such object"* ]]; then
      die "Sandbox '$name' not found on $context."
    fi
    die "$out"
  fi
  [[ -n $out ]] || die "Container '$box' is not a p0code sandbox."
  id=$out
}
resolve_sandbox

case "$action" in
  link)
    ready
    if [[ -t 0 ]]; then
      read -rsp 'One-time relay enrollment token: ' token
      echo >&2
      [[ -n $token ]] || die "Enrollment token is empty."
      printf '%s\n' "$token" | cli_stdin relay link "$relay_url" --token-stdin
    else
      cli_stdin relay link "$relay_url" --token-stdin
    fi ;;
  unlink)
    ready
    cli relay unlink ;;
  status)
    meta=$(engine inspect --format '{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.RestartCount}}|{{.State.StartedAt}}|{{index .Config.Labels "dev.p0code.commit"}}' "$id")
    IFS='|' read -r state exit_code oom_killed restarts started_at commit <<< "$meta"
    echo "$box: $state"
    [[ -z $commit ]] || echo "commit: $commit"
    if [[ -n $started_at && $started_at != 0001-01-01T00:00:00Z ]]; then
      echo "started: $started_at"
    fi
    if [[ -n $restarts && $restarts != 0 ]]; then
      echo "restarts: $restarts"
    fi
    if [[ $state == running ]]; then
      if server_ready_once; then
        echo "server: ready"
        cli relay status
      else
        echo "server: unavailable"
        echo "Run 'sandbox.sh $context logs $name' to inspect container logs." >&2
      fi
    else
      if [[ $oom_killed == true ]]; then
        echo "exit: $exit_code (OOM killed)"
      elif [[ -n $exit_code && $exit_code != 0 ]]; then
        echo "exit: $exit_code"
      fi
      echo "Run 'sandbox.sh $context logs $name' to inspect logs or 'sandbox.sh $context start $name' to restart."
    fi ;;
  logs)
    if [[ $follow == true ]]; then
      engine logs --tail "$tail" -f "$id"
    else
      engine logs --tail "$tail" "$id"
    fi ;;
  remove)
    if [[ $yes == false ]]; then
      if [[ ! -t 0 ]]; then
        die "Refusing to remove '$box' without --yes in non-interactive mode. Export work first with 'sandbox.sh $context export $name > $name.tar'."
      fi
      if [[ $skip_unlink == true ]]; then
        read -rp "Remove sandbox '$box' and its home volume without unlinking relay (project copy, threads, credentials)? [y/N] " reply
      else
        read -rp "Remove sandbox '$box' and its home volume (project copy, threads, credentials)? [y/N] " reply
      fi
      reply_re='^[Yy]([Ee][Ss])?$'
      [[ $reply =~ $reply_re ]] || die "Aborted."
    fi
    state=$(container_state)
    if [[ $state == running ]]; then
      if [[ $skip_unlink == true ]]; then
        echo "Skipping relay unlink for '$box' (--skip-unlink)." >&2
      else
        unlink_out=
        unlink_status=0
        unlink_out=$(cli relay unlink 2>&1) || unlink_status=$?
        if [[ $unlink_status != 0 ]]; then
          echo "Failed to unlink relay for '$box'; container and anonymous volume were preserved." >&2
          if [[ -n $unlink_out ]]; then
            printf '%s\n' "$unlink_out" >&2
          fi
          die "Inspect with 'sandbox.sh $context status $name' or 'sandbox.sh $context logs $name', export work with 'sandbox.sh $context export $name > $name.tar', retry 'sandbox.sh $context unlink $name', or re-run with '--skip-unlink' (and '--yes' in non-interactive mode) to remove without unlinking."
        fi
      fi
      engine stop --time 15 "$id" >/dev/null 2>&1 || true
    fi
    engine rm -fv "$id" >/dev/null
    echo "Removed $box and its anonymous volume." ;;
  pair)
    ready
    cli auth pairing create --ttl 5m ;;
  start)
    engine start "$id" >/dev/null
    ready ;;
  stop)
    engine stop --time 30 "$id" >/dev/null ;;
  shell)
    state=$(container_state)
    [[ $state == running ]] || die "Sandbox '$name' is $state (not running). Run 'sandbox.sh $context start $name' first."
    engine_io exec -it -w /home/node/project "$id" bash ;;
  export)
    [[ ! -t 1 ]] || die "Redirect stdout to a .tar file."
    state=$(container_state)
    [[ $state == running ]] || die "Sandbox '$name' is $state (not running). Run 'sandbox.sh $context start $name' before exporting."
    engine exec "$id" tar -C /home/node/project -cf - . ;;
  *) usage ;;
esac
