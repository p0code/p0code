#!/usr/bin/env bash
# Cherry-picks new upstream T3 Code fixes onto the current branch, keeping their authors.
# Commits that conflict are left for a person or an agent and listed in the report.
# Usage: scripts/upstream-sync.sh <report.md>    (LIMIT caps the fixes tried per run)
set -euo pipefail

report=$1
limit=${LIMIT:-150}
state=.github/upstream-sync-base
queue=.github/upstream-sync-conflicts
# "<sha> <reason>" lines: commits left out by hand. Delete a line and cherry-pick the commit to take it.
skip=.github/upstream-sync-skip
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git fetch -q "${UPSTREAM_URL:-https://github.com/pingdotgg/t3code.git}" main
upstream=$(git rev-parse FETCH_HEAD)
base=$(cat "$state")

history=$work/history subjects=$work/subjects picked=$work/picked conflicts=$work/conflicts manual=$work/manual other=$work/other
touch "$picked" "$conflicts" "$manual" "$other" "$work/next"
git log --format=%B | sed -n 's/^(cherry picked from commit \([0-9a-f]*\))$/\1/p' >"$history"
git log --format=%s >"$subjects"

if [ -f "$skip" ] && grep -vnE '^[0-9a-f]{40} [^[:space:]]' "$skip" >&2; then
  echo "Bad line in $skip: write the full commit SHA, a space and a reason" >&2
  exit 1
fi

pick_commit() {
  local commit=$1 subject line files
  # Also drops it from the conflict queue.
  if [ -f "$skip" ] && grep -q "^$commit " "$skip"; then return 0; fi
  subject=$(git log -1 --format=%s "$commit")
  # "owner/repo#123" would post a backlink on every upstream PR listed, so spell it without the "#".
  line="- ${commit:0:10} ${subject//(#/(upstream PR }"
  if ! [[ $subject =~ ^(fix|perf)(\(|:|!) ]]; then
    echo "$line" >>"$other"
    return 0
  fi
  if grep -qx "$commit" "$history" || grep -Fqx -- "$subject" "$subjects"; then return 0; fi
  files=$(git diff-tree --no-commit-id --name-only -r "$commit")
  # The store mobile app is upstream's own, so mobile-only changes are not ours to carry.
  if ! grep -qv '^apps/mobile/' <<<"$files"; then return 0; fi
  # GitHub's token cannot push workflow changes.
  if grep -q '^\.github/' <<<"$files"; then
    echo "$line (touches .github)" >>"$manual"
  elif git cherry-pick -x "$commit" >/dev/null 2>&1; then
    echo "$line" >>"$picked"
  elif git rev-parse --verify -q CHERRY_PICK_HEAD >/dev/null && git diff --quiet && git diff --cached --quiet; then
    git cherry-pick --skip >/dev/null # already applied
  elif [ -n "$(git diff --name-only --diff-filter=U)" ]; then
    git cherry-pick --abort
    echo "$commit" >>"$work/next"
    echo "$line" >>"$conflicts"
  else
    echo "Unexpected cherry-pick failure at $commit" >&2
    exit 1
  fi
  tried=$((tried + 1))
}

# Retry a rotating window even on days with no fresh fixes. Keep the queue
# in stable order so unchanged conflicts alone never cause a new PR.
tried=0
if [ -s "$queue" ]; then
  count=$(wc -l <"$queue")
  offset=$(( $(date -u +%s) / 86400 * 15 % count ))
  index=0
  while IFS= read -r commit; do
    if ! [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
      echo "Invalid upstream conflict SHA" >&2
      exit 1
    fi
    if (( (index + count - offset) % count < 15 )); then
      git merge-base --is-ancestor "$commit" "$upstream"
      pick_commit "$commit"
    else
      echo "$commit" >>"$work/next"
    fi
    index=$((index + 1))
  done <"$queue"
fi

tried=0
reviewed=$base
for commit in $(git rev-list --reverse --first-parent --no-merges "$base..$upstream"); do
  [ "$tried" -lt "$limit" ] || break
  reviewed=$commit
  pick_commit "$commit"
done

touch "$work/skipped"
if [ -f "$skip" ]; then sed 's/^\(.\{10\}\)[0-9a-f]* /- \1 /' "$skip" >"$work/skipped"; fi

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
  section "Left out by hand" "$work/skipped"
  section "Not fixes (features and chores), not tried" "$other"
  echo
  echo "Opened by the upstream sync automation."
} >"$report"

awk '!seen[$0]++' "$work/next" >"$queue"
if [ "$reviewed" != "$base" ] || ! git diff --quiet -- "$queue"; then
  echo "$reviewed" >"$state"
  git add "$state" "$queue"
  git commit -qm "Note upstream commits reviewed up to ${reviewed:0:10}"
fi
echo "picked=$(wc -l <"$picked" | tr -d ' ') conflicts=$(wc -l <"$conflicts" | tr -d ' ') manual=$(wc -l <"$manual" | tr -d ' ')"
