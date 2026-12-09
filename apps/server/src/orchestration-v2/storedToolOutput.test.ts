import { describe, expect, it } from "vite-plus/test";

import {
  STORED_TOOL_OUTPUT_LIMIT,
  capStoredToolOutput,
  trimStoredOutputText,
} from "./storedToolOutput.ts";

const long = `START${"x".repeat(STORED_TOOL_OUTPUT_LIMIT * 3)}END`;

describe("trimStoredOutputText", () => {
  it("keeps the start and end within the limit, and leaves trimmed text alone", () => {
    const trimmed = trimStoredOutputText(long);
    expect(trimmed.length).toBeLessThanOrEqual(STORED_TOOL_OUTPUT_LIMIT);
    expect(trimmed.startsWith("START")).toBe(true);
    expect(trimmed.endsWith("END")).toBe(true);
    expect(trimmed).toContain("output trimmed to save space");
    expect(trimStoredOutputText(trimmed)).toBe(trimmed);
    expect(trimStoredOutputText("short")).toBe("short");
  });
});

describe("capStoredToolOutput", () => {
  const base = { id: "item", threadId: "thread", status: "completed" } as never as object;

  it("trims command output", () => {
    const item = { ...base, type: "command_execution", input: "ls", output: long } as never;
    const stored = capStoredToolOutput(item) as { output: string };
    expect(stored.output.length).toBeLessThanOrEqual(STORED_TOOL_OUTPUT_LIMIT);
  });

  it("trims tool result text but keeps other fields such as image data", () => {
    const image = { type: "image", data: long, mimeType: "image/png" };
    const item = {
      ...base,
      type: "dynamic_tool",
      toolName: "search",
      input: {},
      output: [{ type: "text", text: long }, image],
    } as never;
    const stored = capStoredToolOutput(item) as { output: ReadonlyArray<unknown> };
    expect((stored.output[0] as { text: string }).text.length).toBeLessThanOrEqual(
      STORED_TOOL_OUTPUT_LIMIT,
    );
    expect(stored.output[1]).toBe(image);
  });

  it("returns the same item when nothing is long", () => {
    const item = { ...base, type: "command_execution", input: "ls", output: "ok" } as never;
    expect(capStoredToolOutput(item)).toBe(item);
  });
});
