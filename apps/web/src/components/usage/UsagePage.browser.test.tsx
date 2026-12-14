import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/usage/UsagePage";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const PREFERENCES_KEY = "t3code:usage-page-preferences:v1";

it("offers a 365-day period and keeps it when picked by click or shortcut", async () => {
  using _environment = installFakeEnvironment([threadWithHistory("thread-a", 1)]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ metric: "cost", windowDays: 30 }));
  using _preferences = { [Symbol.dispose]: () => localStorage.removeItem(PREFERENCES_KEY) };
  await page.viewport(1600, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/usage"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const period = page.getByRole("group", { name: "Usage period" });
  const year = period.getByRole("button", { name: "365 days" });
  await expect.element(year).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(year);
  await expect.element(year).toHaveAttribute("aria-pressed", "true");
  expect(JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}")).toMatchObject({
    windowDays: 365,
  });

  await userEvent.click(period.getByRole("button", { name: "90 days" }));
  await expect.element(year).toHaveAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Control>}{Shift>}5{/Shift}{/Control}");
  await expect.element(year).toHaveAttribute("aria-pressed", "true");
});
