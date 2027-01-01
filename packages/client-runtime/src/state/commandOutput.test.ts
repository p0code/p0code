import { describe, expect, it } from "vite-plus/test";

import { applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT } from "./commandOutput.ts";

describe("applyCommandOutputFrame", () => {
  it("continues an escape and a redraw split across appends", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "install\n12%\u001b[3",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("install\n12%");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "2m\r100%\u001b[0m\n",
      truncated: false,
      running: true,
    });
    // The colour opened before the redraw survives it.
    expect(view.output.text).toBe("install\n\u001b[0;32m100%\u001b[0m\n");
    expect(view.running).toBe(true);
  });

  it("keeps scrollback when a resumed command clears its live screen again", () => {
    const view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "before" + "\n".repeat(64) + "\u001b[2Jafter",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("before\nafter");
    const next = applyCommandOutputFrame(view, {
      kind: "append",
      text: "\u001b[2Jredrawn",
      truncated: false,
      running: true,
    });
    expect(next.output.text).toBe("before\nredrawn");
  });
});
