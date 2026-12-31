import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  parseContextWindow,
  usageContextWindowCell,
  usagePriceTableChanges,
  type UsagePriceDraft,
} from "./usagePriceTable";
import type { UsagePriceTarget } from "./usagePriceTargets";

const price = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };
const target = (
  name: string,
  prices: UsagePriceTarget["prices"],
  aliases: UsagePriceTarget["aliases"] = {},
  contextWindows: UsagePriceTarget["contextWindows"] = {},
): UsagePriceTarget => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  prices,
  aliases,
  contextWindows,
  unavailable: null,
});
const draft = (values: UsagePriceDraft["values"]): UsagePriceDraft => ({
  id: "model:example",
  model: "example",
  isNew: false,
  values,
});

describe("price table edits", () => {
  it("changes only edited columns while preserving each environment's other prices and models", () => {
    const edits = [draft({ inputCostPerMillionTokens: "3" })];
    const a = usagePriceTableChanges(
      target("a", { example: { ...price, cacheReadCostPerMillionTokens: 0 }, untouched: price }),
      edits,
    );
    const b = usagePriceTableChanges(
      target("b", { example: { ...price, outputCostPerMillionTokens: 10 } }),
      edits,
    );
    expect(a.changes).toEqual([
      {
        model: "example",
        price: { ...price, inputCostPerMillionTokens: 3, cacheReadCostPerMillionTokens: 0 },
      },
    ]);
    expect(b.changes).toEqual([
      { model: "example", price: { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 10 } },
    ]);
  });

  it("batches new rows and resets, and distinguishes blank cache rates from explicit zero", () => {
    const plan = usagePriceTableChanges(target("a", { example: price }), [
      { ...draft({}), removed: true },
      {
        id: "new:1",
        model: "  vendor/Model  ",
        isNew: true,
        values: {
          inputCostPerMillionTokens: "2",
          outputCostPerMillionTokens: "8",
          cacheReadCostPerMillionTokens: "0",
          cacheWriteCostPerMillionTokens: "",
        },
      },
    ]);
    expect(plan.errors.size).toBe(0);
    expect(plan.changes).toEqual([
      { model: "example", price: null },
      { model: "vendor/Model", price: { ...price, cacheReadCostPerMillionTokens: 0 } },
    ]);
  });

  it("leaves automatic pricing and mapped models alone when an edit on a shared row is cleared", () => {
    const edits = [draft({ cacheReadCostPerMillionTokens: "" })];
    const custom = usagePriceTableChanges(
      target("a", { example: { ...price, cacheReadCostPerMillionTokens: 1 } }),
      edits,
    );
    const automatic = usagePriceTableChanges(target("b", {}), edits);
    const mapped = usagePriceTableChanges(target("c", {}, { example: "other-model" }), edits);
    expect(custom).toEqual({ changes: [{ model: "example", price }], errors: new Map() });
    expect(automatic).toEqual({ changes: [], errors: new Map() });
    expect(mapped).toEqual({ changes: [], errors: new Map() });
  });

  it("keeps rejecting non-empty price edits on mapped models", () => {
    const mapped = usagePriceTableChanges(target("b", {}, { example: "other-model" }), [
      draft({ cacheReadCostPerMillionTokens: "1" }),
    ]);
    expect(mapped.changes).toEqual([]);
    expect(mapped.errors.get("model:example")).toBe(
      'b maps this model. Remove it from "Apply to" or clear its mapping first.',
    );
  });
});

describe("context window edits", () => {
  const windowDraft = (contextWindow: string, isNew = false): UsagePriceDraft => ({
    id: isNew ? "new:0" : "model:example",
    model: "example",
    isNew,
    values: {},
    contextWindow,
  });

  it("parses whole tokens with k and m suffixes", () => {
    expect(parseContextWindow("131072")).toBe(131_072);
    expect(parseContextWindow(" 128k ")).toBe(128_000);
    expect(parseContextWindow("1M")).toBe(1_000_000);
    expect(parseContextWindow("1,048,576")).toBe(1_048_576);
    expect(parseContextWindow("")).toBeUndefined();
    for (const invalid of ["0", "-5", "abc", "12q"]) expect(parseContextWindow(invalid)).toBeNull();
  });

  it("sets a window on a model with no price and leaves its prices automatic", () => {
    const result = usagePriceTableChanges(target("a", {}), [windowDraft("1m", true)]);
    expect(result).toEqual({
      changes: [{ model: "example", contextWindow: 1_000_000 }],
      errors: new Map(),
    });
  });

  it("clears, keeps and rejects windows without touching saved prices", () => {
    const saved = target("a", { example: price }, {}, { example: 128_000 });
    expect(usagePriceTableChanges(saved, [windowDraft("")]).changes).toEqual([
      { model: "example", contextWindow: null },
    ]);
    expect(usagePriceTableChanges(saved, [windowDraft("128000")]).changes).toEqual([]);
    expect(usagePriceTableChanges(saved, [windowDraft("lots")]).errors.get("model:example")).toBe(
      "Use a whole number of tokens for the context window.",
    );
    expect(usagePriceTableChanges(saved, [{ ...windowDraft(""), removed: true }]).changes).toEqual([
      { model: "example", price: null },
      { model: "example", contextWindow: null },
    ]);
  });

  it("shows mixed and unavailable windows across environments", () => {
    const a = target("a", {}, {}, { example: 1 });
    expect(usageContextWindowCell([a, target("b", {})], "example").placeholder).toBe("Mixed");
    expect(usageContextWindowCell([a, target("c", {}, {}, null)], "example").placeholder).toBe(
      "Unavailable",
    );
    expect(usageContextWindowCell([a], "example").value).toBe("1");
  });
});
