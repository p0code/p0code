#!/usr/bin/env bash
# Cherry-picks new upstream T3 Code fixes onto the current branch, keeping their authors.
# Commits that conflict are left for a person or an agent and listed in the report.
# Usage: scripts/upstream-sync.sh <report.md>    (LIMIT caps the fixes tried per run)
set -euo pipefail

report=$1
limit=${LIMIT:-150}
state=.github/upstream-sync-base

git fetch -q "${UPSTREAM_URL:-https://github.com/pingdotgg/t3code.git}" main
upstream=$(git rev-parse FETCH_HEAD)
base=$(cat "$state")

history=$(mktemp) subjects=$(mktemp) picked=$(mktemp) conflicts=$(mktemp) manual=$(mktemp) other=$(mktemp)
git log --format=%B | sed -n 's/^(cherry picked from commit \([0-9a-f]*\))$/\1/p' >"$history"
git log --format=%s >"$subjects"

tried=0
reviewed=$base
for commit in $(git rev-list --reverse --first-parent --no-merges "$base..$upstream"); do
  [ "$tried" -lt "$limit" ] || break
  reviewed=$commit
  subject=$(git log -1 --format=%s "$commit")
  # "owner/repo#123" would post a backlink on every upstream PR listed, so spell it without the "#".
  line="- ${commit:0:10} ${subject//(#/(upstream PR }"
  if ! [[ $subject =~ ^(fix|perf)(\(|:|!) ]]; then
    echo "$line" >>"$other"
    continue
  fi
  if grep -qx "$commit" "$history" || grep -Fqx -- "$subject" "$subjects"; then continue; fi
  files=$(git diff-tree --no-commit-id --name-only -r "$commit")
  # The store mobile app is upstream's own, so mobile-only changes are not ours to carry.
  if ! grep -qv '^apps/mobile/' <<<"$files"; then continue; fi
  tried=$((tried + 1))
  # GitHub's token cannot push workflow changes.
  if grep -q '^\.github/' <<<"$files"; then
    echo "$line (touches .github)" >>"$manual"
  elif git cherry-pick -x "$commit" >/dev/null 2>&1; then
    echo "$line" >>"$picked"
  elif [ -z "$(git status --porcelain --untracked-files=no)" ]; then
    git cherry-pick --skip >/dev/null 2>&1 || true # already applied
  else
    git cherry-pick --abort
    echo "$line" >>"$conflicts"
  fi
done

section() {
  printf '\n## %s (%s)\n\n' "$1" "$(wc -l <"$2" | tr -d ' ')"
  head -n 200 "$2"
}
{
  echo "Upstream T3 Code fixes up to ${reviewed:0:10}, picked with \`git cherry-pick -x\`."
  echo
  echo "**Merge without squashing**, so authors are kept and the next run knows what is here. Then delete the branch."
  section "Picked" "$picked"
  section "Conflicted, not included" "$conflicts"
  section "Needs a hand" "$manual"
  section "Not fixes (features and chores), not tried" "$other"
  echo
  echo "Opened by the upstream sync automation."
} >"$report"

if [ "$reviewed" != "$base" ]; then
  echo "$reviewed" >"$state"
  git add "$state"
  git commit -qm "Note upstream commits reviewed up to ${reviewed:0:10}"
fi
echo "picked=$(wc -l <"$picked" | tr -d ' ') conflicts=$(wc -l <"$conflicts" | tr -d ' ') manual=$(wc -l <"$manual" | tr -d ' ')"
