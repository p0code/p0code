import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  noon: new Date(2026, 2, 17, 12).getTime(),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));
vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => new Date(state.noon).toISOString().slice(0, 16),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["environment", {}]])) as never,
  useQuietThreadProjection: (() => ({ projection: state.projection })) as never,
  useQuietThreadShell: ((ref: { threadId: ThreadId } | null) =>
    ref?.threadId === "remote-0" ? { title: "Review deployment logs" } : null) as never,
  useDescendantSubagentShells: () => [],
  useHiddenThreadKeys: () => new Set<string>(),
  useProjects: () => [],
  useReopenedRemoteTasks: () => new Set<NodeId>(),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: (() => null) as never,
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map(),
}));
vi.mock(import("../../state/linkedThreadView"), () => ({ useLinkedThreadOpener: () => null }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => false,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => vi.fn()) as never,
}));
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => ({})) as never },
  };
});
vi.mock(import("../ThreadRouteView"), () => ({ useOpenThreadFamily: () => {} }) as never);

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";

const HOUR = 3_600_000;
const NOON = state.noon;

/** 5 working agents, then one finished agent an hour back to back, 900 in all. */
function projectionWithHistory(count = 900): OrchestrationV2ThreadProjection {
  const projection = makeThreadProjectionFixture();
  const subagents = Array.from({ length: count }, (_, index): OrchestrationV2Subagent => {
    const working = index < 5;
    const startedAt = DateTime.makeUnsafe(NOON - (index + 1) * HOUR);
    const completedAt = DateTime.makeUnsafe(NOON - (index + 1) * HOUR + 125_000);
    return {
      id: NodeId.make(`agent-${index}`),
      threadId: projection.thread.id,
      runId: null,
      parentNodeId: NodeId.make("root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex" as OrchestrationV2Subagent["driver"],
      providerInstanceId: projection.thread.providerInstanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`agent-${index}`),
      nativeTaskRef: null,
      prompt: "Check it",
      title: `Agent ${index}`,
      model: "gpt-5.4",
      status: working ? "running" : index === 700 ? "failed" : "completed",
      result: working ? null : "Checked every file and found nothing worth changing in this pass.",
      startedAt,
      completedAt: working ? null : completedAt,
      updatedAt: completedAt,
    };
  });
  return { ...projection, subagents };
}

async function renderPanel(width: number, projection = projectionWithHistory()) {
  state.projection = projection;
  const container = document.createElement("div");
  container.style.cssText = `width:${width}px;height:640px`;
  document.body.append(container);
  const { thread } = projection;
  return render(
    <ThreadSubagentsPanel
      threadRef={scopeThreadRef(EnvironmentId.make("environment"), thread.id)}
    />,
    { container },
  );
}

it("finds one agent among hundreds by day, keyboard, search and status", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  await using screen = await renderPanel(280);
  const row = (index: number) =>
    screen.getByRole("button", { name: new RegExp(`^Agent ${index}\\b`) });

  await expect.element(screen.getByRole("heading", { name: "Working 5" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Today 7" })).toBeVisible();
  const created = formatDateTimeTimestamp(new Date(NOON - 6 * HOUR).toISOString(), "locale");
  await expect.element(row(5)).toHaveAccessibleName(expect.stringContaining(`Created ${created}`));
  await expect.element(row(5)).toHaveAccessibleName(expect.stringContaining("2m"));

  const panel = screen.getByTestId("thread-subagents-panel").element();
  expect(panel.querySelectorAll("[data-subagent-panel-row]").length).toBeLessThan(60);
  expect(
    [...panel.querySelectorAll("[data-subagent-panel-row]")].filter(
      (element) => element.scrollWidth > element.clientWidth,
    ),
  ).toEqual([]);

  await screen.getByRole("searchbox").click();
  await userEvent.keyboard("{Tab}{Tab}");
  await expect.element(row(0)).toHaveFocus();
  // The next press crosses from the working agents, over the heading, into today's.
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}");
  await expect.element(row(4)).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(row(5)).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(row(899)).toHaveFocus();
  await expect.element(row(899)).toBeInViewport();
  await userEvent.keyboard("{Home}");
  await expect.element(row(0)).toHaveFocus();

  await screen.getByRole("searchbox").fill("agent 42");
  await expect.element(row(420)).toBeVisible();
  await expect.element(row(5)).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(row(42)).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(screen.getByRole("searchbox")).toHaveFocus();
  await expect.element(screen.getByRole("searchbox")).toHaveValue("agent 42");
  await screen.getByRole("button", { name: "Clear search" }).click();

  await screen.getByRole("combobox", { name: "Filter by status" }).click();
  await page.getByRole("option", { name: "Failed" }).click();
  await expect.element(row(700)).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Working" })).not.toBeInTheDocument();
  await screen.getByRole("searchbox").fill("nothing here");
  await screen.getByRole("button", { name: "Clear filters" }).click();
  await expect.element(row(0)).toBeVisible();
});

it("filters by a footer count and resets on a second press, keeping the search", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  await using screen = await renderPanel(280);
  const row = (index: number) =>
    screen.getByRole("button", { name: new RegExp(`^Agent ${index}\\b`) });
  const counts = screen.getByRole("group", { name: "Filter by status" });
  const failed = counts.getByRole("button", { name: "1 failed" });
  const working = counts.getByRole("button", { name: "5 working" });
  await expect
    .element(counts.getByRole("button", { name: /stopped|idle/ }))
    .not.toBeInTheDocument();

  await screen.getByRole("searchbox").fill("agent 70");
  await expect.element(row(70)).toBeVisible();
  await failed.click();
  await expect.element(failed).toHaveAttribute("aria-pressed", "true");
  await expect.element(row(700)).toBeVisible();
  await expect.element(row(70)).not.toBeInTheDocument();

  // Still focused, so the keyboard undoes what the pointer did.
  await userEvent.keyboard("{Enter}");
  await expect.element(failed).toHaveAttribute("aria-pressed", "false");
  await expect.element(row(70)).toBeVisible();
  await expect.element(screen.getByRole("searchbox")).toHaveValue("agent 70");

  await screen.getByRole("button", { name: "Clear search" }).click();
  await working.click();
  await failed.click();
  await expect.element(working).toHaveAttribute("aria-pressed", "false");
  await expect.element(row(700)).toBeVisible();
});

it("filters a short list from the footer without adding the search toolbar", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  await using screen = await renderPanel(280, projectionWithHistory(7));
  const done = screen.getByRole("button", { name: "2 done" });
  await done.click();
  await expect.element(screen.getByText("Agent 0", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Agent 5", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("searchbox")).not.toBeInTheDocument();
  await done.click();
  await expect.element(screen.getByText("Agent 0", { exact: true })).toBeVisible();
});

it("keeps dates underneath an open settings dialog", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  await using screen = await renderPanel(280);
  const today = screen.getByRole("heading", { name: "Today 7" });
  await expect.element(today).toBeInViewport();
  const { left, top, width, height } = today.element().getBoundingClientRect();
  const dialog = document.createElement("div");
  dialog.className = "fixed inset-0 z-50";
  document.body.append(dialog);
  try {
    expect(document.elementFromPoint(left + width / 2, top + height / 2)).toBe(dialog);
  } finally {
    dialog.remove();
  }
});

it("reveals matching agents in closed workflow phases and restores their expansion on clear", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  const projection = projectionWithHistory(6);
  const workflow = {
    ...projection.subagents[5]!,
    title: "Verify release",
    workflow: {
      name: "Verify release",
      phases: [
        { index: 1, title: "Acceptance tests" },
        { index: 2, title: "Package" },
      ],
      agents: [
        { index: 1, label: "Check mobile", state: "completed", phaseIndex: 1 },
        {
          index: 2,
          label: "Check desktop",
          state: "failed",
          phaseIndex: 1,
          result: "Missing icon",
        },
        { index: 3, label: "Publish", state: "completed", phaseIndex: 2 },
      ],
    },
  } satisfies OrchestrationV2Subagent;
  await using screen = await renderPanel(330, {
    ...projection,
    subagents: [workflow, ...projection.subagents.slice(0, 5)],
  });
  const search = screen.getByRole("searchbox");
  const desktop = screen.getByText("Check desktop", { exact: true });
  await expect.element(desktop).not.toBeInTheDocument();
  await search.fill("desktop");
  await expect.element(screen.getByText("Verify release", { exact: true })).toBeVisible();
  await expect.element(desktop).toBeVisible();
  await expect.element(screen.getByText("Check mobile", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Package", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Clear search" }).click();
  await expect.element(desktop).not.toBeInTheDocument();

  await screen.getByRole("combobox", { name: "Filter by status" }).click();
  await page.getByRole("option", { name: "Failed" }).click();
  await expect.element(desktop).toBeVisible();
  await screen.getByRole("button", { name: /Acceptance tests/ }).click();
  await expect.element(desktop).not.toBeInTheDocument();
  await search.fill("missing icon");
  await expect.element(desktop).toBeVisible();
  await search.fill("mobile");
  await expect.element(screen.getByText("No matching subagents")).toBeVisible();
});

it("combines machine, model and task terms on the same subagent", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(NOON);
  const projection = projectionWithHistory(10);
  const subagents = projection.subagents.map((agent, index) =>
    index > 1
      ? agent
      : {
          ...agent,
          title: index === 0 ? "Check build" : "Review translations",
          childThreadId: null,
          remoteChild: {
            environmentId: EnvironmentId.make("studio"),
            label: "Mac Studio",
            threadId: ThreadId.make(`remote-${index}`),
          },
        },
  );
  await using screen = await renderPanel(360, { ...projection, subagents });
  const search = screen.getByRole("searchbox");
  await search.fill("translations");
  await expect.element(screen.getByText("Review deployment logs")).not.toBeInTheDocument();
  await search.fill("studio logs");
  await expect.element(screen.getByText("Review deployment logs")).toBeVisible();
  await expect.element(screen.getByText("Review translations")).not.toBeInTheDocument();
  await search.fill('GPT-5.4   "review translations" Studio');
  await expect.element(screen.getByText("Review translations")).toBeVisible();
  await search.fill('"review logs"');
  await expect.element(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
});
