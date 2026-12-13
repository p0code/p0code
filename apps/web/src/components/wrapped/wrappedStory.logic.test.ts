import { describe, expect, it } from "vite-plus/test";

import { WRAPPED_FIXTURE } from "./wrappedFixture";
import { wrappedArchetype, wrappedSlides } from "./wrappedStory.logic";

describe("wrappedSlides", () => {
  it("leaves out slides whose stats are empty instead of showing zeros", () => {
    expect(wrappedSlides(WRAPPED_FIXTURE)).not.toContain("git");
    expect(
      wrappedSlides({
        ...WRAPPED_FIXTURE,
        models: { ...WRAPPED_FIXTURE.models, tokens: null },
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
      ...WRAPPED_FIXTURE,
      rhythm: { ...WRAPPED_FIXTURE.rhythm, prompts: 0, turns: 0 },
      git: null,
    };
    expect(wrappedSlides(quiet)).toEqual(["intro"]);
  });
});

it("calls a year with a big share of prompts after midnight a night owl's", () => {
  expect(wrappedArchetype(WRAPPED_FIXTURE)).toBe("nightOwl");
  const daytime = WRAPPED_FIXTURE.rhythm.promptsByHour.map((count, hour) => (hour < 5 ? 0 : count));
  expect(
    wrappedArchetype({
      ...WRAPPED_FIXTURE,
      rhythm: { ...WRAPPED_FIXTURE.rhythm, promptsByHour: daytime },
    }),
  ).toBe("conductor");
});
