import "~/index.css";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestDetail,
  type PullRequestRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import { PullRequestListGroups } from "./PullRequestListGroups";
import {
  PullRequestMergeSelectionBar,
  PullRequestMergeSelectToggle,
} from "./PullRequestMergeSelection";
import {
  toggleMergeSelection,
  type PullRequestMergeSelection,
} from "./pullRequestMergeSelection.logic";

const state = vi.hoisted(() => ({ newThread: vi.fn(), details: new Map<number, unknown>() }));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: ((target: { input: PullRequestRef }) =>
        state.details.get(target.input.number)) as never,
    },
  };
});

const entry = (number: number, title: string, patch: Partial<EnvironmentPullRequestEntry> = {}) =>
  ({
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("app"),
    projectTitle: "app",
    provider: "github",
    host: "github.com",
    repository: "acme/app",
    number,
    title,
    url: `https://github.com/acme/app/pull/${number}`,
    author: { login: "sam", name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 12,
    deletions: 3,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    viewerReviewRequested: true,
    labels: [],
    checksState: "passing",
    ...patch,
  }) as EnvironmentPullRequestEntry;

const ENTRIES = [
  entry(12, "Fix the parser on empty input"),
  entry(13, "Show the branch in the header", { checksState: "pending" }),
  entry(14, "Rework the settings page", { isDraft: true }),
  entry(15, "Update the docs"),
];

function publishDetail(number: number, headSha: string, status: "success" | "pending" | "failure") {
  const listed = ENTRIES.find((candidate) => candidate.number === number)!;
  const value = AsyncResult.success({
    ...listed,
    headSha,
    checks: [{ name: "ci", status, description: null, url: null }],
    capabilities: { actions: ["merge"] },
    viewerPermissions: { actions: ["merge"] },
  } as unknown as PullRequestDetail);
  const held = state.details.get(number) as Atom.Writable<typeof value> | undefined;
  if (held === undefined) state.details.set(number, Atom.make(value).pipe(Atom.keepAlive));
  else appAtomRegistry.set(held, value);
}

function List({ onPreview }: { onPreview: (number: number) => void }) {
  const [selection, setSelection] = useState<PullRequestMergeSelection | null>(null);
  return (
    <AppAtomRegistryProvider>
      <div className="@container/pr-list flex min-h-96 w-[760px] flex-col gap-4 bg-background p-4 text-foreground">
        <div className="self-end">
          <PullRequestMergeSelectToggle
            selecting={selection !== null}
            onToggle={() => setSelection(selection === null ? new Map() : null)}
          />
        </div>
        <PullRequestListGroups
          groups={[{ key: "reviewRequested", label: "Review requested", entries: ENTRIES }]}
          environmentLabels={null}
          query=""
          selected={null}
          showProvider={false}
          statsRef={() => undefined}
          onSelect={(target) => onPreview(target.number)}
          onIntent={() => undefined}
          hostActionsOf={() => new Set()}
          onActed={() => undefined}
          closingKeys={new Set()}
          sweepingKeys={new Set()}
          onCloseSweepStart={() => undefined}
          mergeSelection={selection}
          onPick={(picked) =>
            setSelection((current) => current && toggleMergeSelection(current, picked))
          }
        />
        {selection === null ? null : (
          <PullRequestMergeSelectionBar
            selection={selection}
            onChange={setSelection}
            onClose={() => setSelection(null)}
            onPreview={(target) => onPreview(target.number)}
          />
        )}
      </div>
    </AppAtomRegistryProvider>
  );
}

it("drafts a merge of exactly the picked pull requests at the commits first read", async () => {
  state.details.clear();
  state.newThread.mockReset().mockResolvedValue({ draftId: "draft", threadId: "thread" });
  publishDetail(12, "a".repeat(40), "success");
  publishDetail(13, "b".repeat(40), "pending");
  publishDetail(15, "c".repeat(40), "success");
  const onPreview = vi.fn();
  await using screen = await render(<List onPreview={onPreview} />);

  await expect.element(screen.getByText("Update the docs")).toBeVisible();
  expect(screen.getByRole("checkbox").elements()).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "Select pull requests" }));
  const review = screen.getByRole("button", { name: "Review selection" });
  await expect.element(review).toBeDisabled();
  await expect.element(screen.getByRole("checkbox", { name: "Select #14" })).toBeEnabled();
  await userEvent.click(screen.getByRole("checkbox", { name: "Select #12" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Select #13" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Select #15" }));
  await expect.element(screen.getByRole("status")).toHaveTextContent("3 selected");
  // Opening a row to read it does not change what is picked.
  await userEvent.click(screen.getByText("Update the docs"));
  expect(onPreview).toHaveBeenCalledWith(15);
  await expect.element(screen.getByRole("status")).toHaveTextContent("3 selected");

  await userEvent.click(review);
  const dialog = page.getByRole("dialog", { name: "Selected pull requests" });
  const open = dialog.getByRole("button", { name: "Draft merge" });
  await expect.element(open).toBeEnabled();

  // A push while the dialog is open stops the handoff until that row is taken out.
  await act(() => publishDetail(15, "d".repeat(40), "success"));
  await expect.element(dialog.getByText("New commits since you selected it")).toBeVisible();
  await expect.element(open).toBeDisabled();
  await expect.element(dialog.getByRole("button", { name: "Draft judge review" })).toBeDisabled();
  await userEvent.click(dialog.getByRole("button", { name: "Remove #15" }));
  expect(state.newThread).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Draft merge" }));

  expect(state.newThread).toHaveBeenCalledTimes(1);
  const [project, options] = state.newThread.mock.calls[0]!;
  expect(project).toEqual({ environmentId: "local", projectId: "app" });
  expect(options.prompt.match(/https:\S+ at commit \w+/gu)).toEqual([
    `https://github.com/acme/app/pull/12 at commit ${"a".repeat(40)}`,
    `https://github.com/acme/app/pull/13 at commit ${"b".repeat(40)}`,
  ]);
});

it("drafts a read-only judge request for selected heads including drafts and failed CI", async () => {
  state.details.clear();
  state.newThread.mockReset().mockResolvedValue({ draftId: "draft", threadId: "thread" });
  publishDetail(12, "a".repeat(40), "failure");
  publishDetail(13, "b".repeat(40), "pending");
  await using screen = await render(<List onPreview={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Select pull requests" }));
  await act(() => publishDetail(14, "c".repeat(40), "success"));
  for (const number of [12, 13, 14]) {
    await userEvent.click(screen.getByRole("checkbox", { name: `Select #${number}` }));
  }
  await userEvent.click(screen.getByRole("button", { name: "Review selection" }));
  const dialog = page.getByRole("dialog", { name: "Selected pull requests" });
  await expect.element(dialog.getByRole("button", { name: "Draft merge" })).toBeDisabled();
  await userEvent.click(dialog.getByRole("button", { name: "Draft judge review" }));
  expect(state.newThread).toHaveBeenCalledTimes(1);
  const [, options] = state.newThread.mock.calls[0]!;
  expect(options.prompt).toContain("convene_judges");
  expect(options.prompt).toContain("read-only");
  expect(options.prompt).not.toContain(ENTRIES[0]!.title);
  expect(options.prompt.match(/https:\S+ at commit \w+/gu)).toEqual([
    `https://github.com/acme/app/pull/12 at commit ${"a".repeat(40)}`,
    `https://github.com/acme/app/pull/13 at commit ${"b".repeat(40)}`,
    `https://github.com/acme/app/pull/14 at commit ${"c".repeat(40)}`,
  ]);
});
