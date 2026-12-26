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

/** Who made a model, or for other labs' models the provider that ran it. */
export const WrappedFamily = Schema.Literals([
  "claude",
  "codex",
  "gemini",
  "cursor",
  "opencode",
  "kiro",
  "muse",
  "pi",
  "fx",
  "other",
]);
export type WrappedFamily = typeof WrappedFamily.Type;

export const WrappedModel = Schema.Struct({ name: TrimmedNonEmptyString, family: WrappedFamily });
export type WrappedModel = typeof WrappedModel.Type;

/** An index into the history's `threads` or `models`. */
const WrappedIndex = NonNegativeInt;
const WrappedMillis = NonNegativeInt;

/**
 * When things happened on one machine in the Wrapped year. Peaks, medians and shares cannot be
 * combined from finished numbers, so machines send times and the client counts once. It holds no
 * prompt text, titles, projects or unlisted model names.
 */
export const WrappedHistory = Schema.Struct({
  threads: Schema.Array(Schema.String),
  models: Schema.Array(WrappedModel),
  /** Everything the user sent, oldest first. */
  prompts: Schema.Array(
    Schema.Struct({
      t: WrappedIndex,
      at: WrappedMillis,
      f: WrappedFamily,
      m: Schema.optionalKey(WrappedIndex),
      phone: Schema.optionalKey(Schema.Literal(1)),
      /** Set for answers to agents and slash commands, which only count in comparisons. */
      untyped: Schema.optionalKey(Schema.Literal(1)),
    }),
  ),
  /** Thread and settle time. */
  settled: Schema.Array(Schema.Tuple([WrappedIndex, WrappedMillis])),
  /** Thread, start and end of every provider turn that finished in the compared days. */
  turns: Schema.Array(Schema.Tuple([WrappedIndex, WrappedMillis, WrappedMillis])),
  /** Tasks agents handed to other agents. */
  tasks: Schema.Array(
    Schema.Struct({
      t: WrappedIndex,
      at: WrappedMillis,
      from: Schema.optionalKey(WrappedIndex),
      to: Schema.optionalKey(WrappedIndex),
    }),
  ),
  /**
   * API-price USD per thread and model, from T3 Code's own turns. Omitted when rates could not
   * load so clients re-read later; `items` is empty when rates loaded with no priced turns.
   * `m` is omitted for unlisted models so private names never leave the machine.
   */
  spend: Schema.optionalKey(
    Schema.Struct({
      since: WrappedMillis,
      items: Schema.Array(
        Schema.Struct({
          t: WrappedIndex,
          m: Schema.optionalKey(WrappedIndex),
          /** The thread's provider, to find its share of what that provider's own history adds up to. */
          d: Schema.optionalKey(Schema.String),
          usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
        }),
      ),
      /** Thread, UTC day start millis, and USD, for finding the peak spend day across machines. */
      byDay: Schema.optionalKey(
        Schema.Array(
          Schema.Tuple([
            WrappedIndex,
            WrappedMillis,
            Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
          ]),
        ),
      ),
    }),
  ),
  /** Set by a client that read an older server's threads. The server's own answer replaces it. */
  fromThreads: Schema.optionalKey(Schema.Literal(1)),
});
export type WrappedHistory = typeof WrappedHistory.Type;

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
