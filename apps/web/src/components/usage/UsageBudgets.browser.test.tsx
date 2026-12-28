import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { UsageBudgets } from "./UsageBudgets";

const fixture = vi.hoisted(() => ({ reads: 0, profile: "host" }));

vi.mock("~/state/entities", () => ({
  useSteadyThreadShells: () => [
    { environmentId: "host", id: "bot", title: "Helper", archivedAt: null },
  ],
  useProfileThreads: (threads: readonly unknown[]) => threads,
}));

vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make(null) };
});

vi.mock("~/state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    activeProfileThreadVisibilityAtom: Atom.make({}),
    isThreadVisibleInActiveProfile: ({ id }: { id: string }) => id === "bot",
  };
});

vi.mock("~/state/server", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const settings = Atom.family((id: string) =>
    Atom.make({
      accountProfiles: [{ id, name: id, excludedInstanceIds: ["private"] }],
      activeAccountProfileId: id,
      botThreads: { bot: {} },
    }),
  );
  const providers = Atom.make([
    { enabled: true, instanceId: "personal" },
    { enabled: true, instanceId: "private" },
  ]);
  return {
    providersIgnoringCheckedAtAtom: () => providers,
    serverEnvironment: {
      settingsValueAtom: () => settings(fixture.profile),
      usageDetails: ({ input }: { input: { untilDay: string } }) => {
        fixture.reads++;
        const row = {
          day: input.untilDay,
          threadId: "bot",
          costUsd: 2,
          records: 1,
          account: "personal",
          unpricedRecords: 0,
        };
        return Atom.make(
          AsyncResult.success({
            totalRows: 2,
            totals: { records: 2 },
            rows: [row, { ...row, threadId: "hidden", costUsd: 88 }],
          }),
        );
      },
    },
  };
});

const host = {
  environmentId: EnvironmentId.make("host"),
  label: "Primary",
  pinned: false,
  isPending: false,
  isConnected: true,
  canReadDiagnostics: true,
  error: null,
  accessRequests: [],
  summary: null,
};
it("isolates budget reminders, filters private records and fetches only with access and a saved budget", async () => {
  const key = 'p0code:usage-budgets:v1:["host","host"]';
  using _cleanup = { [Symbol.dispose]: () => localStorage.removeItem(key) };
  localStorage.removeItem(key);
  const other = { ...host, environmentId: EnvironmentId.make("other"), label: "Build server" };
  await using view = await render(<UsageBudgets environments={[other, host]} />);
  await expect.element(page.getByText("Build server")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Add budget" }).click();
  await page.getByRole("menuitem", { name: "Primary" }).click();
  await expect.element(page.getByRole("heading", { name: "Primary" })).toBeVisible();
  expect(fixture.reads).toBe(0);
  await expect.element(page.getByRole("option", { name: "Bot · Helper" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Account · personal" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Account · private" }))
    .not.toBeInTheDocument();
  await page.getByRole("spinbutton").fill("1");
  await page.getByRole("button", { name: "Save budget" }).click();
  await expect.element(page.getByText("Limit reached")).toBeVisible();
  await expect.element(page.getByText("Weekly · $2.00 / $1.00")).toBeVisible();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("spinbutton").fill("0.05");
  await page.getByRole("button", { name: "Update budget" }).click();
  await expect.element(page.getByText("Weekly · $2.00 / $0.05")).toBeVisible();
  await expect.element(page.getByText("Build server")).not.toBeInTheDocument();
  const reads = fixture.reads;
  await view.rerender(<UsageBudgets environments={[{ ...host, canReadDiagnostics: false }]} />);
  await expect.element(page.getByText("Limit reached")).not.toBeInTheDocument();
  expect(fixture.reads).toBe(reads);
  fixture.profile = "school";
  await view.rerender(<UsageBudgets environments={[host]} />);
  await expect.element(page.getByText("Limit reached")).not.toBeInTheDocument();
  fixture.profile = "host";
  await view.rerender(
    <UsageBudgets environments={[{ ...host, environmentId: EnvironmentId.make("other") }]} />,
  );
  await expect.element(page.getByText("Limit reached")).not.toBeInTheDocument();
  await view.rerender(<UsageBudgets environments={[host]} />);
  await page.getByRole("button", { name: "Remove" }).click();
  expect(localStorage.getItem(key)).toBe("[]");
  await page.getByRole("button", { name: "Add budget" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("heading", { name: "Primary" })).not.toBeInTheDocument();
});
