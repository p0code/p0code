import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  readThemeHalvesRaw,
  readThemePreference,
  setAppearanceMode,
  setTheme,
} from "../../hooks/useTheme";
import {
  getCustomThemes,
  getThemeModes,
  installCustomTheme,
  invalidateCustomThemes,
  GROVE_THEME,
  THEME_PREVIEW_ID,
} from "../../themePalette";
import { ThemeStore } from "./ThemeStore";

vi.mock("../../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("previews without writing, keeps edited copies and restores the previous light/dark mix", async () => {
  const halves = { light: "ocean", dark: "unresolved-published-theme" };
  setAppearanceMode("light");
  setTheme("iris", halves);
  const original = installCustomTheme({
    ...GROVE_THEME,
    id: "fjord",
    label: "Fjord",
    css: "body { color: red }",
  });
  await using screen = await render(<ThemeStore />);
  const open = screen.getByRole("button", { name: "Theme store" });
  const root = document.documentElement;
  const card = page.getByRole("button", { name: /Fjord 2/ });
  await open.click();
  await page.getByRole("searchbox", { name: "Search themes" }).fill("BLUE");
  await expect.element(page.getByRole("button", { name: /Graphite/ })).not.toBeInTheDocument();
  await card.click();
  await page.getByRole("button", { name: "Dark", exact: true }).click();
  expect(root.dataset.themeId).toBe(THEME_PREVIEW_ID);
  expect(root.classList.contains("dark")).toBe(true);
  expect(readThemePreference()).toBe("iris");
  expect(getCustomThemes()).toEqual([original]);
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(root.dataset.themeId).toBe("ocean"));
  await open.click();
  await card.click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(root.dataset.themeId).toBe("ocean");
  expect(readThemeHalvesRaw()).toEqual(halves);
  invalidateCustomThemes();
  const saved = getCustomThemes();
  expect(saved.map((item) => item.id)).toEqual(["fjord", "fjord-2"]);
  expect(saved[0]?.css).toBe(original.css);
  expect(getThemeModes(saved[1]!)).toEqual(["light", "dark"]);
  await card.click();
  await page.getByRole("button", { name: "Apply theme" }).click();
  expect(root.dataset.themeId).toBe("fjord-2");
  expect(root.classList.contains("dark")).toBe(false);
  expect(getCustomThemes()).toHaveLength(2);
  expect(readThemeHalvesRaw()).toEqual({});
  await page.getByRole("button", { name: "Revert" }).click();
  expect(readThemePreference()).toBe("iris");
  expect(readThemeHalvesRaw()).toEqual(halves);
  expect(root.dataset.themeId).toBe("ocean");
});
