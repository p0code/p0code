/** Git 2.55+ event-level switches that shut off hooks even from unseen conditional includes. */
export const HOOK_EVENT_DISABLES: ReadonlyArray<readonly [string, string]> = [
  ["hook.post-checkout.enabled", "false"],
  ["hook.reference-transaction.enabled", "false"],
  ["hook.post-merge.enabled", "false"],
  ["hook.post-rewrite.enabled", "false"],
  ["hook.post-index-change.enabled", "false"],
];
