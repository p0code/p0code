import { createRef } from "react";
import { HistorySwipeNavigation } from "../HistorySwipeNavigation";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarAccountProfileToggle } from "./SidebarAccountProfileMenu";

const switchProfile = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../../state/accountProfiles", () => ({ setActiveAccountProfile: switchProfile }));
const fixture = vi.hoisted(() => ({ count: 3 }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    accountProfiles: [
      { id: "personal", name: "Personal" },
      { id: "school", name: "School" },
      { id: "work", name: "Work" },
    ].slice(0, fixture.count),
    activeAccountProfileId: "personal",
  }),
}));

it("keeps the confirmed profile selected and prevents overlapping switches", async () => {
  const pending = Promise.withResolvers<void>();
  switchProfile.mockReturnValue(pending.promise);
  await using _screen = await render(<SidebarAccountProfileToggle />);
  const personal = page.getByRole("button", { name: "Personal" });
  const school = page.getByRole("button", { name: "School" });
  await personal.click();
  expect(switchProfile).not.toHaveBeenCalled();
  await school.click();
  await expect.element(personal).toHaveAttribute("aria-pressed", "true");
  await expect.element(school).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByRole("group")).toHaveAttribute("aria-busy", "true");
  await school.click();
  expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "school");
  pending.resolve();
  await expect.element(page.getByRole("group")).toHaveAttribute("aria-busy", "false");
});

vi.mock("./useProfileActivity", () => ({
  useProfileActivity: () => new Map([["school", { needsYou: 2, failed: 1, done: 0, working: 3 }]]),
}));
vi.mock("./ProfileEditor", () => ({
  default: ({ profileId }: { profileId: string }) => <div>Editing {profileId}</div>,
}));

it("shows other profiles' activity and lets you edit one without switching", async () => {
  switchProfile.mockClear();
  await using _screen = await render(<SidebarAccountProfileToggle />);
  const school = page.getByRole("button", { name: "School" });
  await expect
    .element(school)
    .toHaveAttribute("aria-description", "2 need you, 1 failed, 0 done, 3 working");
  await school.click({ button: "right" });
  await expect.element(page.getByText("Editing school")).toBeVisible();
  expect(switchProfile).not.toHaveBeenCalled();
});

const navigateHistory = vi.hoisted(() => vi.fn());
vi.mock("../../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));

it("wraps from the first profile to the last without also navigating history", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  switchProfile.mockReset().mockResolvedValue(undefined);
  const contentRef = createRef<HTMLDivElement>();
  await using _screen = await render(
    <>
      <HistorySwipeNavigation />
      <div ref={contentRef}>Threads</div>
      <SidebarAccountProfileToggle contentRef={contentRef} />
    </>,
  );
  const content = contentRef.current!;
  for (const deltaX of [-130, 0, -80, 0]) {
    content.dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true }));
  }
  expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "work");
  expect(navigateHistory).not.toHaveBeenCalled();
});

it("keeps both profiles visible and double clicks out of the editor", async () => {
  fixture.count = 2;
  try {
    switchProfile.mockReset().mockResolvedValue(undefined);
    await using _screen = await render(
      <div style={{ width: 200 }}>
        <SidebarAccountProfileToggle />
      </div>,
    );
    const group = page.getByRole("group").element();
    expect(group.scrollWidth).toBeLessThanOrEqual(group.clientWidth);
    await page.getByRole("button", { name: "Personal" }).dblClick();
    await expect.element(page.getByText("Editing personal")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "School" }).click();
    expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "school");
  } finally {
    fixture.count = 3;
  }
});
