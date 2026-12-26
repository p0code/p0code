import type { WrappedYear } from "@t3tools/contracts";

export type YearReviewSlide =
  | "intro"
  | "volume"
  | "rhythm"
  | "clock"
  | "models"
  | "tokens"
  | "projects"
  | "git"
  | "agents"
  | "devices"
  | "shipping"
  | "summary";

export type YearReviewArchetype =
  | "nightOwl"
  | "conductor"
  | "earlyBird"
  | "explorer"
  | "shipper"
  | "steady";

/** Midnight to 5 AM. */
const LATE_NIGHT_HOURS = 5;

/** The index of the largest count, or null when every count is zero. */
export function busiestIndex(counts: ReadonlyArray<number>): number | null {
  let best: number | null = null;
  counts.forEach((count, index) => {
    if (count > 0 && (best === null || count > counts[best]!)) best = index;
  });
  return best;
}

export function lateNightPrompts(year: WrappedYear): number {
  return year.rhythm.promptsByHour
    .slice(0, LATE_NIGHT_HOURS)
    .reduce((sum, count) => sum + count, 0);
}

function hasActivity(year: WrappedYear): boolean {
  return year.rhythm.prompts > 0 || year.rhythm.turns > 0 || year.git !== null;
}

/** Slides with nothing to say are left out rather than shown as zeros. */
export function yearReviewSlides(year: WrappedYear): ReadonlyArray<YearReviewSlide> {
  if (!hasActivity(year)) return ["intro"];
  const { rhythm, models, projects, agents, devices, shipping } = year;
  const include: ReadonlyArray<readonly [YearReviewSlide, boolean]> = [
    ["intro", true],
    ["volume", rhythm.prompts > 0 || rhythm.turns > 0],
    ["rhythm", rhythm.activeDays > 1],
    ["clock", rhythm.prompts > 0],
    ["models", models.top.length > 0],
    ["tokens", models.tokens !== null && models.tokens.input + models.tokens.output > 0],
    ["projects", projects.top.length > 0],
    ["git", year.git !== null],
    [
      "agents",
      agents.delegated + agents.nativeSubagents + agents.judgesPanels > 0 ||
        agents.peakParallel > 1,
    ],
    [
      "devices",
      devices.platforms.length > 1 ||
        devices.linkedEnvironments > 0 ||
        devices.mobilePrompts > 0 ||
        agents.crossMachineTasks > 0,
    ],
    ["shipping", shipping.pullRequestsOpened + shipping.pullRequestsMerged > 0],
    ["summary", true],
  ];
  return include.flatMap(([slide, shown]) => (shown ? [slide] : []));
}

export function yearReviewArchetype(year: WrappedYear): YearReviewArchetype {
  const { rhythm, models, agents, shipping } = year;
  if (rhythm.prompts >= 20 && lateNightPrompts(year) / rhythm.prompts >= 0.15) return "nightOwl";
  if (agents.peakParallel >= 6) return "conductor";
  const hour = busiestIndex(rhythm.promptsByHour);
  if (hour !== null && hour >= 5 && hour < 9) return "earlyBird";
  if (models.distinctModels >= 6) return "explorer";
  if (shipping.pullRequestsMerged >= 10) return "shipper";
  return "steady";
}

/** Keeps a model id or title readable on the card without measuring text. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
