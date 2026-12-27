import { EnvironmentId, ThreadId, type GitHubActionWatch } from "@t3tools/contracts";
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

function dock(runs: ReadonlyArray<GitHubActionWatch>, canOperate = true) {
  return (
    <div style={{ width: 360 }}>
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <GitHubActionStatus threadRef={threadRef} runs={runs} canOperate={canOperate} />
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
  await using screen = await render(
    dock([run("1"), run("2", { status: "completed", conclusion: "failure" })]),
  );
  await expect.element(screen.getByRole("link", { name: "Workflow 2" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Workflow 1" })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Other workflow runs: 1" }).click();
  await expect.element(screen.getByRole("link", { name: "Workflow 1" })).toBeVisible();

  const stop = screen.getByRole("button", { name: "Stop tracking Workflow 1" });
  await stop.click();
  await expect.element(stop).toBeEnabled();
  await stop.click();
  await expect.element(stop).toBeDisabled();
  expect(state.remove).toHaveBeenCalledTimes(2);
  expect(state.remove).toHaveBeenLastCalledWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, watchId: "1" },
  });
});
