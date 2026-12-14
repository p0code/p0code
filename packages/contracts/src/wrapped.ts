import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/** The year runs midnight to midnight in `timeZone`, the viewer's IANA zone. */
export const WrappedYearInput = Schema.Struct({
  year: Schema.Int.check(Schema.isBetween({ minimum: 2020, maximum: 2100 })),
  timeZone: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type WrappedYearInput = typeof WrappedYearInput.Type;

const Ranked = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Array(Schema.Struct({ ...fields, turns: NonNegativeInt }));

/**
 * One environment's year, computed from its own database and local git. Counts only, plus model
 * ids and project titles: no paths, hosts, emails, or URLs. Empty sections are zeros or null.
 */
export const WrappedYear = Schema.Struct({
  year: Schema.Int,
  rhythm: Schema.Struct({
    threads: NonNegativeInt,
    /** Messages the user typed, from any client. */
    prompts: NonNegativeInt,
    /** Agent runs that started. */
    turns: NonNegativeInt,
    messages: NonNegativeInt,
    activeDays: NonNegativeInt,
    longestStreak: NonNegativeInt,
    /** Index 0 is January. */
    promptsByMonth: Schema.Array(NonNegativeInt),
    /** Index 0 is Sunday. */
    promptsByWeekday: Schema.Array(NonNegativeInt),
    /** Index 0 is midnight to 1 AM, local time. */
    promptsByHour: Schema.Array(NonNegativeInt),
    busiestDay: Schema.NullOr(
      Schema.Struct({ date: TrimmedNonEmptyString, prompts: NonNegativeInt }),
    ),
  }),
  models: Schema.Struct({
    top: Ranked({ model: TrimmedNonEmptyString, driver: Schema.NullOr(ProviderDriverKind) }),
    providers: Ranked({ driver: ProviderDriverKind }),
    distinctModels: NonNegativeInt,
    /** Null when no turn this year recorded token usage. Input includes cache reads. */
    tokens: Schema.NullOr(
      Schema.Struct({
        input: NonNegativeInt,
        cachedInput: NonNegativeInt,
        output: NonNegativeInt,
      }),
    ),
  }),
  projects: Schema.Struct({
    active: NonNegativeInt,
    top: Ranked({ title: TrimmedNonEmptyString }),
  }),
  /** Null when no project's repository had a commit by its configured `user.email`. */
  git: Schema.NullOr(
    Schema.Struct({
      commits: NonNegativeInt,
      repositories: NonNegativeInt,
      /** Null when a repository's line counts could not be read in time. */
      additions: Schema.NullOr(NonNegativeInt),
      deletions: Schema.NullOr(NonNegativeInt),
    }),
  ),
  agents: Schema.Struct({
    /** Children p0code launched: delegate_task, judges, workflow agents. */
    delegated: NonNegativeInt,
    /** Subagents a provider ran on its own. */
    nativeSubagents: NonNegativeInt,
    /** Most runs going at the same moment. */
    peakParallel: NonNegativeInt,
    judgesPanels: NonNegativeInt,
    worktrees: NonNegativeInt,
    /** Threads this environment ran for another environment. */
    crossMachineTasks: NonNegativeInt,
  }),
  devices: Schema.Struct({
    /** Lowercase platform names of clients that signed in: macos, windows, linux, ios, android. */
    platforms: Schema.Array(TrimmedNonEmptyString),
    linkedEnvironments: NonNegativeInt,
    mobilePrompts: NonNegativeInt,
  }),
  shipping: Schema.Struct({
    pullRequestsOpened: NonNegativeInt,
    pullRequestsMerged: NonNegativeInt,
  }),
});
export type WrappedYear = typeof WrappedYear.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  reason: Schema.Literals(["invalidTimeZone", "readFailed"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "invalidTimeZone"
      ? "Unknown time zone."
      : "Your year in p0code could not be read.";
  }
}
