import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

const switchProfile = vi.hoisted(() => vi.fn<() => Promise<void>>());
const fixture = vi.hoisted(() => ({ names: ["Personal", "School"] }));
vi.mock("../../state/accountProfiles", () => ({ setActiveAccountProfile: switchProfile }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => "local",
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));
const profiles = () => ({
  accountProfiles: fixture.names.map((name) => ({ id: name, name })),
  activeAccountProfileId: "Personal",
});
vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  usePrimarySettings: (selector: (settings: ReturnType<typeof profiles>) => unknown) =>
    selector(profiles()),
}));
vi.mock("./useProfileActivity", () => ({
  useProfileActivity: () => new Map([["School", { needsYou: 2, failed: 0, done: 0, working: 1 }]]),
}));
vi.mock("./ProfileEditor", () => ({
  default: ({ profileId }: { profileId: string }) => <div>Editing {profileId}</div>,
}));
vi.mock("./DesktopUpdateBanner", () => ({ DesktopUpdateBanner: () => null }));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarYearReviewNudge", () => ({ SidebarYearReviewNudge: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () => (
    <li className="ml-auto shrink-0">
      <button type="button" aria-label="Update" className="size-8">
        ↓
      </button>
    </li>
  ),
}));

const footer = (width: number) => (
  <SidebarProvider>
    <div data-testid="sidebar" className="bg-sidebar" style={{ width }}>
      <SidebarChromeFooter contentRef={createRef()} />
    </div>
  </SidebarProvider>
);

/** One row, inside the sidebar, with no control overlapping the next. */
function expectOneCleanRow() {
  const row = page.getByTestId("sidebar").getByRole("list").element();
  const bounds = row.getBoundingClientRect();
  expect(bounds.height).toBeLessThanOrEqual(32);
  let right = bounds.left - 0.5;
  for (const button of row.querySelectorAll("button")) {
    const rect = button.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(right - 0.5);
    expect(rect.width).toBeGreaterThanOrEqual(24);
    right = rect.right;
  }
  expect(right).toBeLessThanOrEqual(bounds.right + 0.5);
}

it("shares the utility row, and folds profiles into one menu when the row is full", async () => {
  switchProfile.mockReset().mockResolvedValue(undefined);
  await page.viewport(900, 500);
  await using screen = await render(footer(256));
  const school = page.getByRole("button", { name: "School", exact: true });
  const menu = page.getByRole("button", { name: "Personal · Switch account profile" });

  await expect.element(school).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Update" })).toBeVisible();
  await vi.waitFor(expectOneCleanRow);
  const more = page.getByRole("button", { name: "More", exact: true });
  await more.click();
  await expect.element(page.getByRole("menuitem", { name: "Usage" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Wrapped 2026" })).toBeVisible();
  await more.click();
  await screen.rerender(footer(320));
  await expect.element(more).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Usage", exact: true })).toBeVisible();
  await vi.waitFor(expectOneCleanRow);
  await school.click();
  expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "School");

  await screen.rerender(footer(208));
  await expect.element(school).not.toBeInTheDocument();
  await expect
    .element(menu)
    .toHaveAttribute("aria-description", "School: 2 need you, 0 failed, 0 done, 1 working");
  await vi.waitFor(expectOneCleanRow);
  await menu.click();
  await page.getByRole("menuitemradio", { name: "School" }).click();
  expect(switchProfile).toHaveBeenCalledTimes(2);
  await page.getByRole("menuitemradio", { name: "School" }).click({ button: "right" });
  await expect.element(page.getByText("Editing School")).toBeVisible();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  expect(switchProfile).toHaveBeenCalledTimes(2);
});

it("keeps undo reachable beside the profiles at every width", async () => {
  const undo = vi.fn(async () => {});
  await page.viewport(900, 500);
  await using screen = await render(footer(208));
  useThreadUndoNotice.setState({ notice: { action: "Settled", count: 1, undo } });
  try {
    for (const width of [208, 256, 288, 360]) {
      await screen.rerender(footer(width));
      await expect.element(page.getByRole("button", { name: /undo/ })).toBeVisible();
      await vi.waitFor(expectOneCleanRow);
    }
    await page.getByRole("button", { name: /undo/ }).click();
    expect(undo).toHaveBeenCalledOnce();
  } finally {
    useThreadUndoNotice.setState({ notice: null });
  }
});

it("can hide every shortcut and restore the row from More", async () => {
  const storage = "t3code.hiddenNavigationEntries";
  localStorage.removeItem(storage);
  try {
    await page.viewport(900, 500);
    await using screen = await render(footer(320));
    const settings = screen.getByRole("button", { name: "Settings", exact: true });
    const wrapped = screen.getByRole("button", { name: "Wrapped 2026", exact: true });
    await expect.element(wrapped).toBeVisible();
    await settings.click({ button: "right" });
    await page.getByRole("menuitemcheckbox", { name: "Wrapped 2026" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(wrapped).not.toBeInTheDocument();
    // Once the remaining tools fit, customization must still be reachable by click.
    await screen.getByRole("button", { name: "Customize", exact: true }).click();
    for (const name of ["Settings", "Pull requests", "Issues", "Usage"]) {
      const item = page.getByRole("menuitemcheckbox", { name });
      await expect.element(item).toHaveAttribute("aria-checked", "true");
      await item.click();
      await expect.element(item).toHaveAttribute("aria-checked", "false");
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(wrapped).not.toBeInTheDocument();
    await expect.element(settings).not.toBeInTheDocument();
    expect(localStorage.getItem(storage)).toBe(
      JSON.stringify(["wrapped", "settings", "pullRequests", "issues", "usage"]),
    );
    await vi.waitFor(expectOneCleanRow);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: "Wrapped 2026" }))
      .not.toBeInTheDocument();
    await page.getByRole("menuitem", { name: "Customize" }).click();
    await page.getByRole("menuitem", { name: "Reset to default" }).click();
    await expect.element(settings).toBeVisible();
    await expect.element(wrapped).toBeVisible();
    expect(localStorage.getItem(storage)).toBe("[]");
  } finally {
    localStorage.removeItem(storage);
  }
});
