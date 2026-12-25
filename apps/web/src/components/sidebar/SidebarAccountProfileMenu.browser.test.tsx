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
const fixture = vi.hoisted(() => ({ count: 3, active: "personal" }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    accountProfiles: [
      { id: "personal", name: "Personal" },
      { id: "school", name: "School" },
      { id: "work", name: "Work" },
      { id: "lab", name: "Research Lab" },
      { id: "side", name: "Side projects" },
    ].slice(0, fixture.count),
    activeAccountProfileId: fixture.active,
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
  useProfileActivity: () =>
    new Map([
      ["lab", { needsYou: 3, failed: 0, done: 0, working: 0 }],
      ["school", { needsYou: 2, failed: 1, done: 0, working: 3 }],
    ]),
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
  expect(school.element().querySelector(".rounded-full")).toBeNull();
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

it("shows only the switch for two profiles and opens the editor on right click", async () => {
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
    expect(group.clientWidth).toBe(200);
    expect(page.getByRole("button").elements()).toHaveLength(2);
    await page.getByRole("button", { name: "Personal" }).dblClick();
    await expect.element(page.getByText("Editing personal")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "School" }).click();
    expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "school");
    await page.getByRole("button", { name: "School" }).click({ button: "right" });
    await expect.element(page.getByText("Editing school")).toBeVisible();
  } finally {
    fixture.count = 3;
  }
});

it("offers every profile in the menu when the sidebar is narrow", async () => {
  switchProfile.mockReset().mockResolvedValue(undefined);
  await using _screen = await render(
    <div style={{ width: 200 }}>
      <SidebarAccountProfileToggle />
    </div>,
  );
  await page.getByRole("button", { name: "Switch account profile" }).click();
  await page.getByRole("menuitemradio", { name: "Work" }).click();
  expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "work");
});

it("keeps the fifth profile visible and reports hidden activity", async () => {
  fixture.count = 5;
  fixture.active = "side";
  try {
    switchProfile.mockReset().mockResolvedValue(undefined);
    await using _screen = await render(<SidebarAccountProfileToggle />);
    await expect
      .element(page.getByRole("button", { name: "Side projects" }))
      .toHaveAttribute("aria-pressed", "true");
    const more = page.getByRole("button", { name: /Switch account profile .*2 more/ });
    await expect
      .element(more)
      .toHaveAttribute("aria-description", "3 need you, 0 failed, 0 done, 0 working");
    await expect.element(more).toHaveAttribute("title", expect.stringContaining("3 need you"));
    expect(more.element().querySelector(".rounded-full")).toBeNull();
    await more.click();
    const lab = page.getByRole("menuitemradio", { name: "Research Lab" });
    await expect
      .element(lab)
      .toHaveAttribute("aria-description", "3 need you, 0 failed, 0 done, 0 working");
    expect(lab.element().querySelector(".rounded-full")).toBeNull();
    await lab.click();
    expect(switchProfile).toHaveBeenCalledExactlyOnceWith("local", "lab");
  } finally {
    fixture.count = 3;
    fixture.active = "personal";
  }
});

it("retains keyboard focus when cycling away from a hidden profile", async () => {
  fixture.count = 5;
  fixture.active = "side";
  try {
    await using screen = await render(<SidebarAccountProfileToggle />);
    const side = page.getByRole("button", { name: "Side projects" });
    (side.element() as HTMLElement).focus();
    await expect.element(side).toHaveFocus();
    fixture.active = "personal";
    await screen.rerender(<SidebarAccountProfileToggle />);
    await expect.element(page.getByRole("button", { name: "Personal" })).toHaveFocus();
  } finally {
    fixture.count = 3;
    fixture.active = "personal";
  }
});
