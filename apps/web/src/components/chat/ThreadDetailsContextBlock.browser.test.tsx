import {
  estimatedContextRows,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ContextBreakdown,
} from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";

const breakdown: ContextBreakdown = {
  totalTokens: 147_500,
  maxTokens: 400_000,
  categories: [
    { id: "messages", name: "Messages", tokens: 88_500, estimated: true, kind: "used" },
    { id: "mcp_tools", name: "MCP tools", tokens: 20_900, kind: "used" },
    { id: "system_prompt", name: "SDK prompt", tokens: 10_400, kind: "used" },
    { id: "free_space", name: "Free space", tokens: 219_500, kind: "free" },
    { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
    { id: "mcp_tools_deferred", name: "MCP tools (deferred)", tokens: 98_900, kind: "deferred" },
  ],
  mcpTools: [
    { name: "mcp__docs__search", server: "docs", tokens: 1_200, deferred: false },
    { name: "mcp__docs__read", server: "docs", tokens: 900, deferred: false },
    { name: "mcp__browser__open", server: "browser", tokens: 700, deferred: true },
  ],
};

const asked = vi.hoisted(() => ({ count: 0, data: null as ContextBreakdown | null }));

vi.mock("~/state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/server")>();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      threadContextBreakdown: () => {
        asked.count += 1;
        return Atom.make(AsyncResult.success(asked.data ?? breakdown));
      },
    },
  };
});

import { ThreadDetailsContextBreakdown } from "./ContextBreakdown";
import { ThreadDetailsContextBlock } from "./ThreadDetailsContextBlock";

const usage: ContextWindowSnapshot = {
  usedTokens: 140_000,
  totalProcessedTokens: null,
  maxTokens: 400_000,
  remainingTokens: 260_000,
  usedPercentage: 35,
  remainingPercentage: 65,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningOutputTokens: null,
  lastUsedTokens: null,
  lastInputTokens: null,
  lastCachedInputTokens: null,
  lastOutputTokens: null,
  lastReasoningOutputTokens: null,
  toolUses: null,
  durationMs: null,
  compactsAutomatically: true,
  autoCompactThreshold: 367_000,
  cost: null,
  updatedAt: "2026-12-13T10:00:00.000Z",
};

const target = {
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
  isScratch: false,
};

function usedModeSettings(): Disposable {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDisplayMode: "used" });
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
}

describe("ThreadDetailsContextBlock", () => {
  it("keeps the expanded summary, remainder and free space live", async ({ onTestFinished }) => {
    using _settings = usedModeSettings();
    asked.data = estimatedContextRows(100, 400_000, 4_000, [
      { name: "task_status", server: "t3-code", tokens: 1000, estimated: true, deferred: false },
    ]);
    onTestFinished(() => {
      asked.data = null;
    });
    const block = (usedTokens: number) => (
      <ThreadDetailsContextBlock usage={{ ...usage, usedTokens }} breakdownTarget={target} />
    );
    await using screen = await render(block(100));
    await screen.getByRole("button", { name: "Context" }).click();
    await expect.element(screen.getByText("≈100")).toBeVisible();
    await screen.rerender(block(140_000));
    await expect.element(screen.getByText("p0code instructions")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "MCP tools 1" })).toBeVisible();
    await expect.element(screen.getByText("≈135k")).toBeVisible();
    await screen.rerender(block(180_000));
    await expect.element(screen.getByText("45% used")).toBeVisible();
    await expect.element(screen.getByText("≈175k")).toBeVisible();
    await expect.element(screen.getByText("220k")).toBeVisible();
  });

  it.for([
    { used: undefined, max: 400_000, summary: "? / 400k" },
    { used: 120_000, max: 0, summary: "120k / ?" },
  ])("shows only known counts for $summary", async ({ used, max, summary }, { onTestFinished }) => {
    asked.data = estimatedContextRows(used, max, 0, []);
    onTestFinished(() => {
      asked.data = null;
    });
    await using screen = await render(<ThreadDetailsContextBreakdown {...target} />);
    await screen.getByRole("button", { name: "What fills the context" }).click();
    await expect.element(screen.getByText(summary)).toBeVisible();
    await expect.element(screen.getByText("Free space")).not.toBeInTheDocument();
  });

  it("shows the summary and bar alone when the agent has no breakdown", async () => {
    using _settings = usedModeSettings();
    await using screen = await render(
      <div className="w-72">
        <ThreadDetailsContextBlock
          usage={{ ...usage, autoCompactThreshold: null }}
          breakdownTarget={null}
        />
      </div>,
    );

    await expect.element(screen.getByText("Context", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("35% used")).toBeVisible();
    await expect.element(screen.getByText("140k / 400k")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Context" })).not.toBeInTheDocument();
  });

  it("opens to what fills the context, asking the agent only once opened", async () => {
    using _settings = usedModeSettings();
    asked.count = 0;
    await using screen = await render(
      <div className="w-72 bg-background">
        <ThreadDetailsContextBlock usage={usage} breakdownTarget={target} />
      </div>,
    );

    await expect.element(screen.getByText("35% used")).toBeVisible();
    expect(asked.count).toBe(0);

    const toggle = screen.getByRole("button", { name: "Context" });
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");

    // The summary follows the agent's own count once it is there.
    await expect.element(screen.getByText("37% used")).toBeVisible();
    await expect.element(screen.getByText("148k / 400k")).toBeVisible();
    await expect.element(screen.getByText("Messages")).toBeVisible();
    await expect.element(screen.getByRole("img", { name: "Estimated" })).toHaveTextContent("≈");
    await expect.element(screen.getByText("System prompt")).toBeVisible();
    await expect.element(screen.getByText("22.1%")).toBeVisible();
    await expect.element(screen.getByText("Autocompact buffer")).toBeVisible();
    await expect.element(screen.getByText("Free space")).toBeVisible();
    await expect.element(screen.getByText("Not in the window")).toBeInTheDocument();
    await expect
      .element(screen.getByText("Compacts automatically at about 367,000 tokens."))
      .toBeVisible();

    const loadedTools = screen.getByRole("button", { name: "MCP tools 2" });
    await expect.element(loadedTools).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "MCP tools (deferred) 1" }))
      .toBeVisible();
    await loadedTools.click();
    await expect.element(screen.getByText("mcp__docs__search")).toBeVisible();
    await expect.element(page.getByText("mcp__browser__open")).not.toBeInTheDocument();
  });
});
