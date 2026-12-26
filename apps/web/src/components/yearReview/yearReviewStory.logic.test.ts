import { describe, expect, it } from "vite-plus/test";

import { YEAR_REVIEW_FIXTURE } from "./yearReviewFixture";
import { yearReviewArchetype, yearReviewSlides } from "./yearReviewStory.logic";

describe("yearReviewSlides", () => {
  it("leaves out slides whose stats are empty instead of showing zeros", () => {
    expect(yearReviewSlides(YEAR_REVIEW_FIXTURE)).not.toContain("git");
    expect(
      yearReviewSlides({
        ...YEAR_REVIEW_FIXTURE,
        models: { ...YEAR_REVIEW_FIXTURE.models, tokens: null },
        shipping: { pullRequestsOpened: 0, pullRequestsMerged: 0 },
        git: { commits: 12, repositories: 1, additions: null, deletions: null },
      }),
    ).toEqual([
      "intro",
      "volume",
      "rhythm",
      "clock",
      "models",
      "projects",
      "git",
      "agents",
      "devices",
      "summary",
    ]);
  });

  it("has only the intro for a year with no activity", () => {
    const quiet = {
      ...YEAR_REVIEW_FIXTURE,
      rhythm: { ...YEAR_REVIEW_FIXTURE.rhythm, prompts: 0, turns: 0 },
      git: null,
    };
    expect(yearReviewSlides(quiet)).toEqual(["intro"]);
  });
});

it("calls a year with a big share of prompts after midnight a night owl's", () => {
  expect(yearReviewArchetype(YEAR_REVIEW_FIXTURE)).toBe("nightOwl");
  const daytime = YEAR_REVIEW_FIXTURE.rhythm.promptsByHour.map((count, hour) =>
    hour < 5 ? 0 : count,
  );
  expect(
    yearReviewArchetype({
      ...YEAR_REVIEW_FIXTURE,
      rhythm: { ...YEAR_REVIEW_FIXTURE.rhythm, promptsByHour: daytime },
    }),
  ).toBe("conductor");
});
