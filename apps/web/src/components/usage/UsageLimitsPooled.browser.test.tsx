import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
    await screen.getByRole("searchbox").fill("personal");
    await expect
      .element(screen.getByText("ChatGPT Personal on Desk", { exact: true }))
      .toBeVisible();
  });
});

it("finds a shared HTTP quota by either machine without matching account IDs or endpoints", async () => {
  const source = {
    id: UsageLimitSourceId.make("gateway"),
    kind: "http" as const,
    label: "Gateway",
    endpoint: "https://private.example.org/quota",
    checkedAt,
    accounts: [],
    quotaAccounts: [
      { id: "sensitive@example.org", label: "Work", windows: [] },
      { id: "second", label: "Personal", windows: [] },
    ],
  };
  const presentations = new Map(
    ["Laptop", "Studio"].map(
      (label) =>
        [
          EnvironmentId.make(label),
          {
            entry: { target: { label } },
            serverConfig: { providers: [], usageLimitSources: [source] },
          },
        ] as const,
    ),
  );
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  const search = screen.getByRole("searchbox");
  for (const machine of ["Laptop", "Studio"]) {
    await search.fill(machine + " work");
    await expect.element(screen.getByText("Gateway", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Work")).toBeVisible();
    await expect.element(screen.getByText("Personal")).not.toBeInTheDocument();
  }
  await search.fill("example.org");
  await expect.element(screen.getByText("No matching accounts.")).toBeVisible();
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled Antigravity attribution", () => {
  function antigravity(
    instanceId: string,
    displayName: string,
    windows: ServerProviderUsageLimits["windows"],
  ): ServerProvider {
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("antigravity"),
      displayName,
      enabled: true,
      installed: true,
      version: "0.1.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: { checkedAt, windows },
    };
  }
  const rolling = {
    id: "gemini-5h",
    label: "Gemini · 5-hour",
    kind: "session" as const,
    usedPercent: 0,
    windowDurationMins: 300,
  };
  const weekly = {
    id: "gemini-weekly",
    label: "Gemini · Weekly",
    kind: "weekly" as const,
    usedPercent: 20,
    windowDurationMins: 7 * 24 * 60,
  };
  const modelRows = [
    "Gemini 3.8 Flash (High)",
    "Gemini 3.8 Flash (Low)",
    "Gemini 3.8 Flash (Medium)",
    "Claude Opus 4.6 (Thinking)",
    "GPT-OSS 120B (Medium)",
  ].map((name) => ({
    id: name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-"),
    label: `All Models · ${name}`,
    kind: "other" as const,
    usedPercent: 0,
    resetsAt: "2026-10-25T21:00:00.000Z",
  }));

  it("recomputes pooled totals for matching names and machines without searching private email", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const work = {
      ...antigravity("work", "Work", [{ ...rolling, usedPercent: 20 }]),
      auth: { status: "authenticated" as const, email: "sensitive@example.org" },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [work, antigravity("school", "School", [{ ...rolling, usedPercent: 60 }])],
          },
        },
      ],
      [
        EnvironmentId.make("mobile"),
        { entry: { target: { label: "Laptop" } }, serverConfig: { providers: [work] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    const search = screen.getByRole("searchbox", { name: "Search by account or machine" });
    const total = screen.getByText("60%", { exact: true });
    await expect.element(total).toBeVisible();
    await userEvent.keyboard("{Control>}f{/Control}");
    await expect.element(search).toHaveFocus();
    await search.fill(" LAPtop  wor ");
    await expect.element(screen.getByText("80%", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^School:/ })).not.toBeInTheDocument();
    await search.fill("sensitive");
    await expect.element(screen.getByText("No matching accounts.")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(search).toHaveValue("");
    await expect.element(total).toBeVisible();
    await search.fill("school");
    await expect.element(screen.getByText("40%", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Clear search" }).click();
    await expect.element(search).toHaveFocus();
    await expect.element(total).toBeVisible();
  });

  it("orders accounts across windows by the selected quota and restores the original order", async () => {
    using _resetSettings = {
      [Symbol.dispose]() {
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      },
    };
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDisplayMode: "left" });
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              antigravity("personal", "Personal", [
                { ...rolling, usedPercent: 18 },
                { ...weekly, usedPercent: 81 },
              ]),
              antigravity("school", "School", [
                { ...rolling, usedPercent: 75 },
                { ...weekly, usedPercent: 12 },
              ]),
              antigravity("lab", "Lab", [{ ...rolling, usedPercent: 30 }]),
            ],
          },
        },
      ],
    ]);
    const panel = () => (
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
    );
    await using screen = await render(panel());
    const order = () =>
      Array.from(
        screen.container.querySelectorAll('button[aria-label*="Segment"]'),
        (button) => button.getAttribute("aria-label")?.split(":")[0],
      );
    expect(order()).toEqual(["Lab", "Personal", "School", "Personal", "School"]);
    const weeklySort = screen.getByRole("button", { name: /Sort by Gemini · Weekly/ });
    await weeklySort.click();
    await expect.element(weeklySort).toHaveAttribute("aria-pressed", "true");
    expect(order()).toEqual(["School", "Personal", "Lab", "School", "Personal"]);
    await weeklySort.click();
    expect(order()).toEqual(["Personal", "School", "Lab", "Personal", "School"]);
    await weeklySort.click();
    expect(order()).toEqual(["Lab", "Personal", "School", "Personal", "School"]);
    await expect.element(weeklySort).toHaveAttribute("aria-pressed", "false");

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDisplayMode: "used" });
    await screen.rerender(panel());
    await weeklySort.click();
    expect(order()).toEqual(["Personal", "School", "Lab", "Personal", "School"]);
    await screen.getByRole("button", { name: /Sort by Gemini · 5-hour/ }).click();
    expect(order()).toEqual(["School", "Lab", "Personal", "School", "Personal"]);
  });

  it("renders one row per reported window and no per-model rows", async () => {
    const paid = antigravity("antigravity_paid", "Antigravity Paid", [
      {
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 7 * 24 * 60,
      },
      rolling,
      weekly,
      ...modelRows,
    ]);
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [paid] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("Claude & GPT (shared) · 5-hour")).toBeVisible();
    await expect.element(screen.getByText("Gemini · Weekly")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Sort by/ })).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Gemini 3.8 Flash");
    expect(
      screen.container.querySelectorAll('button[aria-label^="Antigravity Paid: "]'),
    ).toHaveLength(4);
  });

  it("keeps anonymous readings on four hosts distinct and readable at panel widths", async () => {
    const hosts = [
      "MacBook",
      "remoteTasker4",
      "howard-acer",
      "VeryLongEnvironmentNameWithoutSpacesForWrapping",
    ];
    const resetsAt = "2026-10-25T19:15:00.000Z";
    const presentations = new Map(
      hosts.map((label, index) => [
        EnvironmentId.make(label),
        {
          entry: { target: { label } },
          serverConfig: {
            providers: [
              antigravity("antigravity", "Antigravity", [
                { ...rolling, usedPercent: 28, resetsAt },
                { ...weekly, usedPercent: index === 0 ? 62 : 63, resetsAt },
              ]),
            ],
          },
        },
      ]),
    );
    const panel = (width: number) => (
      <div style={{ width }}>
        <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />
      </div>
    );
    await using screen = await render(panel(940));
    for (const width of [940, 300]) {
      await screen.rerender(panel(width));
      const buttons = Array.from(
        screen.container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Antigravity: "]'),
      );
      expect(buttons).toHaveLength(8);
      for (const host of hosts) {
        const rows = buttons.filter((button) => button.innerText.includes(host));
        expect(rows).toHaveLength(2);
        expect(rows[0]?.innerText).toContain("72% left");
        expect(rows[1]?.innerText).toContain(host === hosts[0] ? "38% left" : "37% left");
        for (const row of rows) {
          expect(row.getAttribute("aria-label")).toContain(host);
          expect(row.innerText).toContain("3h 15m");
          expect(row.clientWidth).toBeLessThan(width);
          for (const element of [row, ...row.querySelectorAll("span")]) {
            if (element.clientWidth > 0)
              expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
          }
        }
      }
    }
  });

  it("shows an account only in the shared window it reported", async () => {
    const paid = antigravity("antigravity_paid", "Antigravity Paid", [
      {
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 60,
        windowDurationMins: 300,
      },
      rolling,
      weekly,
    ]);
    const trial = antigravity("antigravity_trial", "Antigravity Trial", [rolling, weekly]);
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [paid, trial] },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("Claude & GPT (shared) · 5-hour")).toBeVisible();
    expect(
      screen.container.querySelectorAll('button[aria-label^="Antigravity Trial: "]'),
    ).toHaveLength(2);
    expect(
      screen.container.querySelectorAll('button[aria-label^="Antigravity Paid: "]'),
    ).toHaveLength(3);
  });
});

describe("UsageLimitsPooled usageDisplayMode", () => {
  it("renders left vs used wording, bar fills, and pace labels consistently", async () => {
    using _resetSettings = {
      [Symbol.dispose]() {
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      },
    };
    const provider: ServerProvider = {
      ...managedChatGpt("codex", "Codex"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "session",
            label: "5 hours",
            kind: "session",
            usedPercent: 41,
            windowDurationMins: 300,
            resetsAt: "2026-10-25T19:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
      ],
    ]);
    const now = Date.parse(checkedAt);

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDisplayMode: "left" });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={now} />,
    );
    await expect.element(screen.getByRole("searchbox")).not.toBeInTheDocument();
    await expect.element(screen.getByText("59%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("left", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /59% left.*60% of the window left/ }))
      .toBeVisible();

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDisplayMode: "used" });
    await screen.rerender(<UsageLimitsPooled presentations={presentations} now={now} />);
    await expect.element(screen.getByText("41%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("used", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /41% used.*40% of the window elapsed/ }))
      .toBeVisible();
  });
});
