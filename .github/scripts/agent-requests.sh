#!/usr/bin/env bash
# Compare native, AGENTS.md only, p0code only and combined, without logging request bodies.
set -euo pipefail
cd "$(dirname "$0")/../../evals"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
cases=mcp-tool-use/cases/capabilities.ndjson
count="$(jq -s 'length' "$cases")"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
models=(claude-sonnet-5-5 gpt-6.2-astra)
if [[ ${1:-} == --live ]]; then
  : "${ANTHROPIC_API_KEY:?Live benchmark requires a dedicated key}"
  models=(claude-sonnet-5-5)
  echo '### Live model scores with simulated tools' | tee -a "$summary"
else
  echo '### Offline request comparison' | tee -a "$summary"
fi
status=0
for model in "${models[@]}"; do
  for arm in native tools; do
    for instructions in drop repository; do
      out="$dir/$model-$arm-$instructions"
      args=(mcp-tool-use/run.ts --cases "$cases" --model "$model" --arm "$arm" --user-instructions "$instructions")
      if [[ ${1:-} == --live ]]; then
        node "${args[@]}" --samples 1 --max-steps 4 --out "$out"
        jq -se --argjson count "$count" 'length == $count and all(.[]; .error == null)' "$out/results.jsonl" >/dev/null
        passed="$(jq -s '[.[] | select(.pass)] | length' "$out/results.jsonl")"
        echo "- $model / $arm / $instructions — $passed/$count passed" | tee -a "$summary"
        if [[ $passed -ne $count ]]; then
          jq -r 'select(.pass != true) | "  - Failed " + .id' "$out/results.jsonl" | tee -a "$summary"
          status=1
        fi
        continue
      fi
      node "${args[@]}" --dry-run | jq -se --argjson count "$count" --arg arm "$arm" --arg instructions "$instructions" '
        def native:
          if .tools then [.tools[] | select(.name | startswith("mcp__t3-code__") | not)]
          else [.input[] | select(.type == "additional_tools")] end;
        if length == $count and $count > 0 and all(.[];
          ((tostring | contains("## p0code orchestration")) == ($arm == "tools")) and
          ((tostring | contains("# AGENTS.md instructions")) == ($instructions == "repository")) and
          (native | length > 0))
        then map(native)
        else error("Missing cases, tools or wrong instruction set") end
      ' > "$out"
      cmp "$dir/$model-native-drop" "$out"
    done
  done
  if [[ ${1:-} != --live ]]; then
    echo "- $model — native tool definitions preserved across four configurations and $count scenarios." | tee -a "$summary"
  fi
done
exit "$status"
