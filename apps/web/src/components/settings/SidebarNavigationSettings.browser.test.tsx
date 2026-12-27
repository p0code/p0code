import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

const support = vi.hoisted(() => ({ pullRequests: true, issues: true }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePullRequestsSupported: () => support.pullRequests,
  useIssuesSupported: () => support.issues,
}));

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      support.pullRequests = true;
      support.issues = true;
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("counts supported shortcuts and retains the preferences for unavailable ones", async () => {
    using _cleanup = withCleanHiddenEntries();
    support.pullRequests = false;
    support.issues = false;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(["issues"]));
    await using screen = await render(<SidebarNavigationSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Navigation entries: 3 of 3 on" }));
    const issues = page.getByRole("menuitemcheckbox", { name: "Issues Unavailable" });
    await expect.element(issues).toHaveAttribute("aria-disabled", "true");
    await expect.element(issues).toHaveAttribute("aria-checked", "false");
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Usage" }));
    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(["issues", "usage"]));
    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 2 of 3 on" }))
      .toBeVisible();
  });

  it("keeps other hidden entries when removing the retired board", async () => {
    using _cleanup = withCleanHiddenEntries();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(["board", "issues"]));
    await using screen = await render(<SidebarNavigationSettings />);

    await userEvent.click(screen.getByRole("button", { name: "Navigation entries: 4 of 5 on" }));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Usage" }));
    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(["issues", "usage"]));
  });

  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", { name: "Navigation entries: 5 of 5 on" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);

    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Issues" });
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");
    await userEvent.click(issuesItem);
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 4 of 5 on" }))
      .toBeVisible();

    await userEvent.keyboard("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await userEvent.click(resetButton);

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: 5 of 5 on" }))
      .toBeVisible();
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
