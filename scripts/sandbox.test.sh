#!/usr/bin/env bash
# Integration test. Uses a disposable sandbox on an explicitly selected Docker context.
set -euo pipefail
context=${1:?Pass a test Docker context}
script="$(dirname "$0")/sandbox.sh"
name="test-$(date +%s)-$$"
repo=$(mktemp -d)
id=
cleanup() {
  if [[ -n $id ]]; then docker --context "$context" rm -fv "$id" >/dev/null 2>&1 || true; fi
  rm -rf "$repo"
}
trap cleanup EXIT
git init -q "$repo"
echo original > "$repo/example file"
echo .env > "$repo/.gitignore"
echo private > "$repo/.env"
git -C "$repo" add .
git -C "$repo" -c user.name=Test -c user.email=test@example.org commit -qm Initial
echo dirty >> "$repo/example file"
if "$script" "$context" create "$name" "$repo"; then exit 1; fi
git -C "$repo" restore "example file"
"$script" "$context" create "$name" "$repo"
id=$(docker --context "$context" inspect --format '{{.Id}}' "p0-sandbox-$name")
inside() { docker --context "$context" exec "$id" "$@"; }
inside sh -ec 'cd project; test ! -e .env; test ! -e .git; test "$(cat "example file")" = original; echo changed > result'
"$script" "$context" list | grep -Fq "$name"
status_out=$("$script" "$context" status "$name")
printf '%s\n' "$status_out" | grep -Fq "server: ready"
"$script" "$context" logs "$name" --tail 20 >/dev/null
"$script" "$context" pair "$name" >/dev/null
"$script" "$context" unlink "$name" >/dev/null
"$script" "$context" stop "$name"
stopped_out=$("$script" "$context" status "$name")
printf '%s\n' "$stopped_out" | grep -Fq "p0-sandbox-$name: exited"
"$script" "$context" start "$name"
"$script" "$context" export "$name" > "$repo/result.tar"
test "$(tar -xOf "$repo/result.tar" ./result)" = changed
if "$script" "$context" remove "$name" </dev/null 2>/dev/null; then exit 1; fi
"$script" "$context" remove "$name" --yes >/dev/null
id=
if docker --context "$context" inspect "p0-sandbox-$name" >/dev/null 2>&1; then exit 1; fi
echo "Sandbox smoke test passed"
