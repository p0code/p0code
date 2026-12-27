#!/usr/bin/env bash
# Exercise the checked-out release, without a provider login or live infrastructure.
set -euo pipefail
cd "$(dirname "$0")/../.."
suites=(
  evals/mcp-tool-use/agentCapabilities.test.ts
  packages/provider-core/src/server/orchestrationInstructions.test.ts
  packages/provider-acp/src/server/clientTerminals.test.ts
  apps/server/src/provider/{AgentContextBudget,CodexDeveloperInstructions}.test.ts
  apps/server/src/mcp/{McpHttpServer,McpToolAccess,resolveAgentTools}.test.ts
  apps/server/src/mcp/toolkits/{deploy,device,issues,preview,pullRequests,worktree}/handlers.test.ts
  apps/server/src/mcp/toolkits/orchestrator/tools.test.ts
  apps/server/src/peer/PeerForwarding.test.ts
)
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
status=0
vp test run "${suites[@]}" --reporter=default --reporter=json --outputFile.json="$report" || status=$?
{
  printf '### Agent capabilities · %s\n\n' "$(git rev-parse --short HEAD)"
  echo 'Offline checks of provider settings, instructions and tool calls. No model inference.'
  echo
  jq -r '
    "| Suite | Passed | Total |", "| --- | ---: | ---: |",
    (.testResults[] | "| \(.name | split("/")[-2:] | join("/")) | \([.assertionResults[] | select(.status == "passed")] | length) | \(.assertionResults | length) |"),
    "| **Overall** | **\(.numPassedTests)** | **\(.numTotalTests)** |"
  ' "$report"
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
# A moved or skipped suite must not turn missing coverage into a pass.
jq -e --argjson count "${#suites[@]}" '
  .success and (.testResults | length == $count) and
  all(.testResults[]; (.assertionResults | length) > 0) and .numPassedTests == .numTotalTests
' "$report" >/dev/null || exit 1
exit "$status"
