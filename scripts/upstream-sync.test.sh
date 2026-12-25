#!/usr/bin/env bash
# Exercise a real conflict and its later recovery without contacting GitHub.
set -euo pipefail
sync=$(cd "$(dirname "$0")" && pwd)/upstream-sync.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export UPSTREAM_URL=$tmp/upstream
export GIT_AUTHOR_NAME=fixture GIT_COMMITTER_NAME=fixture
export GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_EMAIL=test@example.com
export GIT_CONFIG_GLOBAL=/dev/null
git init -q -b main "$UPSTREAM_URL"
cd "$UPSTREAM_URL"
echo original >file
git add file
git commit -qm base
base=$(git rev-parse HEAD)
git clone -q . "$tmp/fork"
echo upstream >file
git commit -qam 'fix: update file'
fix=$(git rev-parse HEAD)
echo separate >feature
git add feature
git commit -qm 'feat: separate review'
tip=$(git rev-parse HEAD)

cd "$tmp/fork"
mkdir .github
queue=.github/upstream-sync-conflicts
touch "$queue"
echo "$base" >.github/upstream-sync-base
echo local >file
git add .
git commit -qm fork
"$sync" "$tmp/report"
test "$(cat "$queue")" = "$fix"
test "$(cat .github/upstream-sync-base)" = "$tip"
test ! -e feature
head=$(git rev-parse HEAD)
"$sync" "$tmp/report"
test "$(git rev-parse HEAD)" = "$head"
echo original >file
git commit -qam 'restore compatibility'
"$sync" "$tmp/report"
test ! -s "$queue"
test "$(cat file)" = upstream
test "$(cat .github/upstream-sync-base)" = "$tip"
test -z "$(git status --porcelain)"

# A commit left out by hand is neither picked nor queued, but the report still names it.
cd "$UPSTREAM_URL"
echo unwanted >unwanted
git add unwanted
git commit -qm 'fix: unwanted change'
skipped=$(git rev-parse HEAD)
cd "$tmp/fork"
echo "$skipped not wanted here" >.github/upstream-sync-skip
git add .
git commit -qm 'skip one'
"$sync" "$tmp/report"
test ! -e unwanted
test ! -s "$queue"
test "$(cat .github/upstream-sync-base)" = "$skipped"
grep -qx -- "- ${skipped:0:10} not wanted here" "$tmp/report"
grep -qx '## Left out by hand (1)' "$tmp/report"

# A skipped commit already waiting in the queue leaves it.
echo "$skipped" >"$queue"
git commit -qam 'queue the skipped one'
"$sync" "$tmp/report"
test ! -s "$queue"
test ! -e unwanted

# A line the script could not match must stop the run, not be ignored.
head=$(git rev-parse HEAD)
for bad in "${skipped:0:10} short" "$skipped"; do
  echo "$bad" >.github/upstream-sync-skip
  if "$sync" "$tmp/report" 2>/dev/null; then exit 1; fi
  test "$(git rev-parse HEAD)" = "$head"
done
