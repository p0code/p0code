import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { MissingWorkspaceWarning } from "./ThreadWorkspaceDialog";

const actions = vi.hoisted(() => ({
  prepare: vi.fn(async () => ({
    _tag: "Success",
    value: { worktreePath: "/new", isOnPullRequestHead: true },
  })),
  move: vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("../../state/sourceControlActions", () => ({
  usePreparePullRequestThreadAction: () => ({
    isAllowed: true,
    isPending: false,
    run: actions.prepare,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => actions.move }));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  readThreadShell: () => ({ worktreePath: "/missing" }),
}));

const thread = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("thread"));
const pr = { repository: "owner/repo", number: 36, url: "https://github.com/owner/repo/pull/36" };
const warning = (
  <MissingWorkspaceWarning
    thread={thread}
    projectRoot="/repo"
    path="/missing"
    pullRequests={[pr]}
    canMove
    checking={false}
    changeProject={false}
    onCheck={() => {}}
  />
);

it("reconnects the remote thread to the verified PR worktree", async () => {
  await using _screen = await render(warning);
  await page.getByRole("button", { name: "Restore from PR #36" }).click();
  expect(actions.prepare).toHaveBeenCalledWith({ reference: pr.url, mode: "restore" });
  await vi.waitFor(() =>
    expect(actions.move).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, target: { type: "directory", path: "/new" } },
    }),
  );
});

it("keeps the thread in place when the checkout does not match the PR", async () => {
  actions.move.mockClear();
  actions.prepare.mockResolvedValueOnce({
    _tag: "Success",
    value: { worktreePath: "/wrong", isOnPullRequestHead: false },
  });
  await using _screen = await render(warning);
  await page.getByRole("button", { name: "Restore from PR #36" }).click();
  await expect.element(page.getByText("Could not restore the pull request.")).toBeVisible();
  expect(actions.move).not.toHaveBeenCalled();
});
