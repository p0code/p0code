import {
  contextWindowOverride,
  modelFamilyCandidates,
  modelFamilyName,
} from "@t3tools/shared/modelFamily";

/**
 * A user's override wins, then OpenCode's catalog. Custom endpoints often list no limit, so a
 * model of the same family the catalog does know lends its window, the smallest when several do.
 */
export function resolveContextWindow(
  model: string,
  catalog: ReadonlyMap<string, number> | undefined,
  overrides: Readonly<Record<string, number>>,
): number | undefined {
  const override = contextWindowOverride(overrides, model);
  if (override !== undefined) return override;
  const listed = catalog?.get(model);
  if (listed !== undefined && listed > 0) return listed;
  if (catalog === undefined) return undefined;
  for (const family of modelFamilyCandidates(model)) {
    let smallest: number | undefined;
    for (const [slug, window] of catalog) {
      if (slug === model || window <= 0 || modelFamilyName(slug) !== family) continue;
      smallest = smallest === undefined ? window : Math.min(smallest, window);
    }
    if (smallest !== undefined) return smallest;
  }
  return undefined;
}
