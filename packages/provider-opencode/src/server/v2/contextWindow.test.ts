import { describe, expect, it } from "@effect/vitest";

import { resolveContextWindow } from "./contextWindow.ts";

describe("resolveContextWindow", () => {
  const model = "wandb/deepseek-ai/DeepSeek-V4.1-Flash-1017";
  const catalog = new Map([
    [model, 0],
    ["deepseek/deepseek-v4-flash", 1_048_576],
    ["openrouter/deepseek/deepseek-v4-flash", 1_000_000],
    ["deepseek/deepseek-v4-pro", 2_000_000],
    ["deepseek/deepseek-v3.2", 163_840],
  ]);

  it("uses a user override, matched by the full or unprefixed model ID", () => {
    expect(resolveContextWindow(model, catalog, { [model]: 128_000 })).toBe(128_000);
    expect(
      resolveContextWindow(model, catalog, { "deepseek-ai/DeepSeek-V4.1-Flash-1017": 64_000 }),
    ).toBe(64_000);
  });

  it("uses the catalog's own positive limit", () => {
    expect(resolveContextWindow("deepseek/deepseek-v3.2", catalog, {})).toBe(163_840);
  });

  it("borrows the smallest window of the same family and variant when the catalog has none", () => {
    expect(resolveContextWindow(model, catalog, {})).toBe(1_000_000);
    expect(resolveContextWindow("custom/DeepSeek-V4-Pro-0813", catalog, {})).toBe(2_000_000);
  });

  it("skips models without a known family", () => {
    expect(resolveContextWindow("custom/my-model", catalog, {})).toBeUndefined();
    expect(resolveContextWindow("custom/qwen-9-max", catalog, {})).toBeUndefined();
    expect(resolveContextWindow(model, undefined, {})).toBeUndefined();
  });
});
