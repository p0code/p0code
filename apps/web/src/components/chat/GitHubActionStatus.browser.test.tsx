import {
  EnvironmentId,
  ThreadId,
  type GitHubActionWatch,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.remove }));
vi.mock("~/state/threads", () => ({ threadEnvironment: { removeGitHubAction: {} } }));

import { ComposerBanner } from "./ComposerBanner";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { GitHubActionStatus } from "./GitHubActionStatus";
import { composerShowsAllBackgroundTasks } from "./composerWatches";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

function run(id: string, overrides: Partial<GitHubActionWatch> = {}): GitHubActionWatch {
  return {
    id,
    url: `https://github.com/p0code/p0code/actions/runs/${id}`,
    name: `Workflow ${id}`,
    headSha: "abc",
    status: "in_progress",
    conclusion: null,
    startedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

function dock(
  runs: ReadonlyArray<GitHubActionWatch>,
  canOperate = true,
  pullRequests?: ReadonlyArray<ThreadPullRequestLink>,
  width = 360,
) {
  return (
    <div style={{ width }}>
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <GitHubActionStatus
            threadRef={threadRef}
            runs={runs}
            canOperate={canOperate}
            pullRequests={pullRequests}
          />
        </ComposerBanner.Column>
        <ComposerStashBadge count={2} menuOpen={false} pulseKey={0} onToggleMenu={() => {}} />
      </ComposerBanner.Dock>
    </div>
  );
}

it("follows a run from queued to its conclusion on one line beside Stash", async () => {
  const name = "A very long workflow name that cannot possibly fit beside the stash tab";
  await using screen = await render(dock([run("1", { name, status: "checking" })]));
  await expect.element(screen.getByText("Checking…")).toBeVisible();
  await screen.rerender(dock([run("1", { name, status: "queued" })]));
  await expect.element(screen.getByText("Queued")).toBeVisible();
  const link = screen.getByRole("link", { name });
  await expect.element(link).toHaveAttribute("href", run("1").url);

  const status = screen.container.querySelector("[data-github-action-status]")!;
  const stash = screen.container.querySelector("[data-composer-shoulder-tab]")!;
  expect(status.getBoundingClientRect().right).toBeLessThanOrEqual(
    stash.getBoundingClientRect().left,
  );
  expect(status.getBoundingClientRect().height).toBeLessThanOrEqual(
    stash.getBoundingClientRect().height,
  );

  await screen.rerender(dock([run("1", { name })]));
  await expect.element(screen.getByText("Running")).toBeVisible();
  for (const [conclusion, label] of [
    ["success", "Passed"],
    ["failure", "Failed"],
    ["unavailable", "Status unavailable"],
    ["expired", "Tracking expired"],
  ] as const) {
    await screen.rerender(dock([run("1", { name, status: "completed", conclusion })]));
    await expect.element(screen.getByText(label)).toBeVisible();
  }

  await screen.rerender(dock([run("1", { name })], false));
  await expect
    .element(screen.getByRole("button", { name: /Stop tracking/ }))
    .not.toBeInTheDocument();
});

it("leads with the failed run and stops tracking only the run the user dismisses", async () => {
  state.remove.mockReset();
  state.remove
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const running = run("52076945802", {
    id: "watch-1",
    name: "Publish",
    headSha: "ad4bd060a905a0e3e880698dd3ad3e33e1f5d831",
  });
  const failed = run("52076810187", {
    id: "watch-2",
    name: "Publish",
    headSha: "ac3fe736fe0fe7499770c318ec4349b7cbd2b300",
    status: "completed",
    conclusion: "failure",
  });
  await using screen = await render(dock([running, failed]));
  await expect.element(screen.getByText("ac3fe73")).toBeVisible();
  await expect.element(screen.getByText("ad4bd06")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Other workflow runs: 1" }).click();
  await expect.element(screen.getByText("ad4bd06")).toBeVisible();
  // A status refresh must not change which run an expanded row dismisses.
  const runOrder = () => Array.from(screen.container.querySelectorAll("a"), (link) => link.href);
  const before = runOrder();
  await screen.rerender(dock([running, { ...failed, conclusion: "success" }]));
  await expect.element(screen.getByText("Passed")).toBeVisible();
  expect(runOrder()).toEqual(before);
  await screen.rerender(dock([{ ...running, headSha: failed.headSha }, failed]));
  await expect.element(screen.getByText("#…45802")).toBeVisible();
  await expect.element(screen.getByText("#…10187")).toBeVisible();

  const stop = screen.getByRole("button", {
    name: "Stop tracking Publish · p0code/p0code #52076945802 · ac3fe73",
  });
  await stop.click();
  await expect.element(stop).toBeEnabled();
  await stop.click();
  await expect.element(stop).toBeDisabled();
  expect(state.remove).toHaveBeenCalledTimes(2);
  expect(state.remove).toHaveBeenLastCalledWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, watchId: "watch-1" },
  });
});

it("groups PR and workflow watches without hiding unrelated work or stopping the other watch", async () => {
  const pr = watchedPullRequest();
  const workflow = run("17", { name: "Publish docs", status: "queued" });
  const tasks = [
    { kind: "monitor", taskId: "pull-request-watch:github.com/p0code/p0code#296" },
    { kind: "monitor", taskId: "github-action:17" },
  ] as const;
  expect(composerShowsAllBackgroundTasks(tasks, [pr], [workflow])).toBe(true);
  expect(composerShowsAllBackgroundTasks(tasks, [], [workflow])).toBe(false);
  expect(composerShowsAllBackgroundTasks(tasks, [pr], undefined)).toBe(false);
  expect(
    composerShowsAllBackgroundTasks(
      [...tasks, { kind: "monitor", taskId: "logs" }],
      [pr],
      [workflow],
    ),
  ).toBe(false);
  expect(
    composerShowsAllBackgroundTasks(
      [...tasks, { kind: "command", taskId: "build" }],
      [pr],
      [workflow],
    ),
  ).toBe(false);
  state.remove.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(dock([workflow], true, [pr], 800));
  const prLink = screen.getByRole("link", { name: "p0code/p0code#296" });
  await expect.element(prLink).toHaveAttribute("href", pr.url);
  await expect.element(screen.getByText("Queued")).toBeVisible();
  const rows = screen.container.querySelectorAll("[data-composer-banner-row]");
  expect(rows[0]!.getBoundingClientRect().top).toBeCloseTo(rows[1]!.getBoundingClientRect().top, 0);
  await screen.getByRole("button", { name: "Stop watching #296" }).click();
  expect(state.remove).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      repository: pr.repository,
      host: pr.host,
      number: 296,
      watching: false,
    },
  });
  await screen.rerender(dock([workflow], false, [pr]));
  await expect.element(screen.getByRole("button", { name: /Stop/ })).not.toBeInTheDocument();
  expect(
    screen.container.querySelector("[data-github-action-status]")!.getBoundingClientRect().right,
  ).toBeLessThanOrEqual(
    screen.container.querySelector("[data-composer-shoulder-tab]")!.getBoundingClientRect().left,
  );
  await screen.rerender(dock([], true, [pr]));
  await expect.element(screen.getByText("Watching")).toBeVisible();
});

function watchedPullRequest(): ThreadPullRequestLink {
  const now = "2026-12-27T00:00:00.000Z";
  return {
    host: "github.com",
    repository: "p0code/p0code",
    number: 296,
    url: "https://github.com/p0code/p0code/pull/296",
    source: "agent",
    linkedAt: now,
    snapshot: null,
    stack: null,
    watch: {
      startedAt: now,
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: now,
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    },
  };
}

it("surfaces a blocked PR ahead of passing checks and dismisses only that watch", async () => {
  const pr = watchedPullRequest();
  const snapshot = {
    state: "open",
    title: "Fix status",
    headBranch: "example",
    baseBranch: "main",
    isDraft: false,
    updatedAt: pr.linkedAt,
    syncedAt: pr.linkedAt,
  } as const;
  const passing = { ...pr, snapshot: { ...snapshot, checksState: "passing" } } as const;
  const failed = {
    ...pr,
    number: 302,
    url: pr.url.replace("296", "302"),
    snapshot: { ...snapshot, checksState: "failing" },
  } as const;
  state.remove.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(dock([], true, [passing, failed]));
  await expect
    .element(screen.getByRole("link", { name: "p0code/p0code#302" }))
    .toHaveAttribute("href", failed.url);
  await expect.element(screen.getByText("Failed")).toBeVisible();
  await screen.getByRole("button", { name: "Stop watching #302" }).click();
  expect(state.remove).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      host: pr.host,
      repository: pr.repository,
      number: 302,
      watching: false,
    },
  });
  await screen.rerender(
    dock([], true, [
      passing,
      { ...failed, snapshot: { ...passing.snapshot, mergeability: "conflicting" } },
    ]),
  );
  await expect.element(screen.getByText("Has conflicts")).toBeVisible();
  await screen.getByRole("button", { name: "More" }).click();
  await expect.element(screen.getByText("All checks passed")).toBeVisible();
});

it("copies each watch's current status without changing the watch or sending markup", async () => {
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  state.remove.mockReset();
  const watch = watchedPullRequest();
  const workflow = run("12", { name: "Publish", headSha: "", status: "queued" });
  await using screen = await render(dock([workflow], false, [watch]));
  await screen.getByRole("button", { name: "Copy status for Publish" }).click();
  expect(copy).toHaveBeenLastCalledWith(`Publish · Queued\n${workflow.url}`);
  const updated = {
    ...watch,
    watch: { ...watch.watch!, headSha: "abcd12345678" },
    snapshot: {
      title: "Fix   the\npreview",
      state: "open",
      checksState: "failing",
      headBranch: "example",
      baseBranch: "main",
      isDraft: false,
      updatedAt: watch.linkedAt,
      syncedAt: watch.linkedAt,
    },
  } as const;
  await screen.rerender(dock([workflow], false, [updated]));
  await screen.getByRole("button", { name: "Copy status for p0code/p0code#296" }).click();
  expect(copy).toHaveBeenLastCalledWith(
    `p0code/p0code#296 · Fix the preview · Checks failed · abcd123\n${watch.url}`,
  );
  expect(state.remove).not.toHaveBeenCalled();
});
