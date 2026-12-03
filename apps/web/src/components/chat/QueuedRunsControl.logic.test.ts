import { describe, expect, it } from "vite-plus/test";

import { moveQueuedRun } from "./QueuedRunsControl.logic";

describe("moveQueuedRun", () => {
  it("moves a run up, ahead of the one it was dropped on", () => {
    expect(moveQueuedRun(["a", "b", "c"], "c", "a")).toEqual({
      order: ["c", "a", "b"],
      beforeRunId: "a",
    });
  });

  it("moves a run down, and to the end", () => {
    expect(moveQueuedRun(["a", "b", "c"], "a", "b")).toEqual({
      order: ["b", "a", "c"],
      beforeRunId: "c",
    });
    expect(moveQueuedRun(["a", "b", "c"], "a", "c")).toEqual({
      order: ["b", "c", "a"],
      beforeRunId: null,
    });
  });

  it("ignores a drop in place or on something that is no longer queued", () => {
    expect(moveQueuedRun(["a", "b"], "a", "a")).toBeNull();
    expect(moveQueuedRun(["a", "b"], "a", "gone")).toBeNull();
  });
});
