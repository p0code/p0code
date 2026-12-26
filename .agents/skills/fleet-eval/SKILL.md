---
name: fleet-eval
description: Run the p0code fleet eval with Claude Code delegates, capture live tool activity, and compare a candidate with a baseline. Use for requested tooling evals and prompt experiments.
---

# Fleet eval

Start in the p0code project. Read [the run guide](../../../evals/fleet/README.md).
Use a fresh output directory under `evals/runs` per arm. Prepare one arm before
editing the product and grade it before preparing the other. Keep the model,
cases, prompts, sample count and grading rules fixed.

For experiments outside product files, create a sandbox from `evals` with
`vp run fleet --init --out runs/lab`. Use `--instructions runs/lab` when preparing
an arm. Review the exact changes in the packet and live brief before running.

1. From `evals`, run `vp run fleet --out runs/<arm>` with the requested options.
   Preparation and grading are offline. Stop here for a dry run.
2. Check `orchestrator_capabilities` for the selected Claude Code instance and model.
   When using subscription quota, check its account and limits with `p0_code`.
   Send each object from the freshly generated `tasks.json` to `delegate_task`
   as written. Use new children per sample and keep the child-to-sample mapping.
   The decisions children write their own answers. Never carry out simulated actions.
   Verify the executed model on completion. Follow the returned `next` instruction.
3. After each live child's completion, call `t3_thread_read` on its childThreadId
   with `view:"activity"`, `afterPosition:-1`, `limit:100`, `runLimit:50` and
   `maxCharsPerItem:20000`. Follow pagination and recover truncated items.
   Save the oldest-first array of `{type,status,text}` for command_execution,
   dynamic_tool and assistant_message items only to `background-<n>.json`
   inside that arm. Preserve tool errors and duplicate calls. Keep raw data local.
4. Repeat the preparation command with `--grade`, adding
   `--baseline runs/<earlier>/results.jsonl` for comparisons. Report live
   behavior separately from simulated choices. Inspect failing actions and
   check whether the recorded test outcome matches the actual output.
   Missing answers or provider failures mean an incomplete run. Never fill in
   answers, silently replace a model, or discard a failing sample.
