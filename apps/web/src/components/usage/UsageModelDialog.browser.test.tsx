import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UsageModelDialog } from "./UsageModelDialog";

describe("UsageModelDialog", () => {
  it("exposes model stats and upstream provider totals to screen readers", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={{
          model: "example-model",
          provider: "opencode",
          upstreamProviders: [
            {
              providerId: "opencode-go",
              costUsd: 2,
              totalTokens: 750_000,
              records: 1,
              unpricedRecords: 0,
            },
            {
              providerId: null,
              costUsd: 0,
              totalTokens: 250_000,
              records: 1,
              unpricedRecords: 1,
            },
          ],
          costUsd: 2,
          totalTokens: 1_000_000,
          tokens: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 900_000,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 2,
          unpricedRecords: 1,
          unpricedTokens: 250_000,
          costShare: 1,
          tokenShare: 1,
        }}
        environments={[]}
        metric="cost"
        chartWindow={{
          days: [],
          hours: [],
          resolution: "day",
          timeZone: "UTC",
          referenceTime: undefined,
          hour12: false,
        }}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    for (const [label, value] of [
      ["Cost", "$2.00"],
      ["Tokens", "1M"],
      ["Per 1M tokens", "$2.67"],
      ["Cache hit", "90.0%"],
    ] as const) {
      await expect
        .element(dialog.getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("definition").getByText(value, { exact: true }).first())
        .toBeVisible();
    }
    const table = dialog.getByRole("table");
    for (const [provider, cost, tokens] of [
      ["opencode-go", "$2.00", "750K"],
      ["Unknown", "Unpriced", "250K"],
    ] as const) {
      const row = table
        .getByRole("row")
        .filter({ has: page.getByRole("rowheader", { name: provider }) });
      await expect.element(row.getByRole("cell", { name: cost, exact: true })).toBeVisible();
      await expect.element(row.getByRole("cell", { name: tokens, exact: true })).toBeVisible();
    }
  });
});
