# Fleet eval

Run this from a p0code thread with Claude Code available. Ask the agent to
`Use $fleet-eval to run the core suite with three samples and compare against runs/before/results.jsonl`.
Omit the comparison for the first run. The [skill](../../.agents/skills/fleet-eval/SKILL.md)
prepares the inputs, launches Claude Code children, collects the activity
and grades the results. Keep the run directories local. They can include
machine paths, project instructions and raw tool output.

| Suite            | What Claude does                                                                     | Children at three samples |
| ---------------- | ------------------------------------------------------------------------------------ | ------------------------- |
| `core` (default) | Runs a real background test and separately proposes the next action for 34 scenarios | 6                         |
| `transfer`       | Handles seven variations, including explicit parallel reviews and a known PR number  | 3                         |
| `skills`         | Handles four browser recovery and mobile launch decisions                            | 3                         |

| Model ID            | Selection                             |
| ------------------- | ------------------------------------- |
| `claude-sonnet-5-5` | Default                               |
| `claude-opus-5-5`   | Optional, if available on the account |

The CLI makes no model calls. Only the delegated runs consume the configured
Claude Code account's quota. Check the account and remaining allowance in
p0code before running. With subscription authentication there is no separate
API key or per-request dollar estimate. Each live job also runs one small
test file in the current checkout.

## Compare two versions

Run `vp i` at the repository root first. Start with a small selection if needed,
for example `--case background,matched --samples 1`. Use the same suite,
case selection, sample count and model for preparation and grading.

```sh
cd evals
vp run fleet --out runs/before
# Run the generated tasks and capture the live activity using the skill.
vp run fleet --out runs/before --grade

# Edit the product instructions, skill or tool description.
vp run fleet --out runs/after
# Run the new tasks in fresh children and capture activity again.
vp run fleet --out runs/after --grade --baseline runs/before/results.jsonl
```

Preparation writes `tasks.json` with one input per `delegate_task` call.
Use a new directory each time. The runner refuses to overwrite a manifest.
The decisions child reads `context.txt` and writes `decisions-<n>.json`.
For the live child, the parent saves the chronological tool and message
items from `t3_thread_read` as `background-<n>.json` following the skill.
Use the actual tool activity even if the final reply reports success.

Read `summary.txt` for pass counts. A case passes only when a strict majority
of its samples pass. Inspect `failed` in `results.jsonl` for the individual
checks. Missing or duplicate answers stop grading. Compare the same cases
and grading rules on both sides. If a grader changes, regrade both sets of
original responses. Run the candidate again to check variability.

## Edit the environment

Create an editable copy under the ignored runs directory. From `evals/` run

```sh
vp run fleet --init --out runs/lab
# Edit runs/lab, then prepare the experiment.
vp run fleet --instructions runs/lab --out runs/experiment
```

The sandbox contains the p0code system append in `system.md`, the offered
tool descriptions in `tools.json`, both project instruction files and both
testing skills. Keep the background section heading intact for live jobs.
The live brief uses that section and the wait tool description. The decision
packet uses all six files. Tool schemas and handlers always come from the
checkout. Use only trusted instructions, since the live child runs commands.
Omit `--instructions` for a fresh snapshot of the product.

- [cases.ts](cases.ts) holds sanitized user prompts, preceding events, sources
  and expectations. Keep private history out of prompts and include a control
  where the tempting alternative is correct. Only context and prompt go into
  the model packet. Treat a historical incident that passes on the baseline
  as regression coverage.
- The [runner](run.ts) imports the Claude system append, visible MCP tools,
  input decoders and check logic from [mcp-tool-use](../mcp-tool-use/run.ts).
  Edit their product sources and prepare a fresh run. Add a tool name to
  `offered` if a new case needs it.
- For a skill-only comparison, use `--suite skills` with the same
  `system.md`, `tools.json`, `AGENTS.md` and `CLAUDE.md`. Change only the
  relevant `.agents/skills/<name>/SKILL.md`. Compare the two `context.txt`
  files before sending the tasks.
- Run the offline grader tests from the root with
  `vp test run evals/fleet/*.test.ts`.

## What a pass establishes

The live task uses the running p0code installation. Its brief includes the
checkout's background guidance and wait tool description so a change can be
tested without replacing the active server. The grader checks the requested
command, a single matching wait using the returned ID, polling and partial
reads, and a final report consistent with the captured exit code. A successful
test alone cannot pass the orchestration check.

Decision cases share a packet within each sample. They measure proposed calls
and replies with the relevant project skills already supplied. p0code calls
are decoded with the product's MCP input schemas. Native tools have
case-specific checks. Claude can load the wait schema alongside a launch.
Registering the wait before the launch result fails. The scenarios never
open PRs, start remote jobs, drive browsers or operate devices. They do not
measure skill discovery or the success of later steps. Use `--case` for a
single scenario to check for influence from neighboring examples.
