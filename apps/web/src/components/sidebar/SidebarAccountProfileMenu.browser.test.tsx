import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarAccountProfileToggle } from "./SidebarAccountProfileMenu";

const switchProfile = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "local" }));
vi.mock("../../state/accountProfiles", () => ({ setActiveAccountProfile: switchProfile }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    accountProfiles: [
      { id: "personal", name: "Personal" },
      { id: "school", name: "School" },
    ],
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
