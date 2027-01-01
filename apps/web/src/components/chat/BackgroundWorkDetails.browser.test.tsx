import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), async (original) => ({
  ...(await original()),
  useCommandOutputStreaming: () => true,
}));
const commandOutput = (text: string, truncated = false) =>
  Atom.make(
    AsyncResult.success<CommandOutputView, never>({
      output: { ...EMPTY_TERMINAL_OUTPUT, text, truncated },
      running: true,
    }),
  );
let commandOutputAtom = commandOutput("");
vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      v2: { ...actual.orchestrationEnvironment.v2, commandOutput: () => commandOutputAtom },
    },
  };
});

import { render } from "../../../test/render";
import { backgroundWorkNowItem } from "./ThreadActivityBanners";
import { CommandOutputPanel } from "./CommandOutputPanel";
import { ThreadNow } from "./ThreadNow";

it("keeps a linked subagent accessible when filtering to work that blocks completion", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  const view = (latestRunBackgroundWake: boolean) => (
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("mac"),
        threadId: ThreadId.make("parent"),
        latestRunBackgroundWake,
        tasks: [
          {
            taskId: "remote-task",
            itemId: remoteItemId,
            kind: "subagent",
            description: "Implement Anzen",
          },
          { taskId: "preview", kind: "command", description: "Preview server" },
          { taskId: "checks", kind: "command", description: "Release checks", awaited: true },
          { taskId: "tail", kind: "monitor", description: "Release logs" },
          {
            taskId: "pull-request-watch:github.com/acme/app#1",
            kind: "monitor",
            description: "Watching pull request #1",
          },
        ],
        turnItems: [
          {
            id: remoteItemId,
            threadId: ThreadId.make("parent"),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Implement Anzen",
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
            type: "subagent",
            subagentId: NodeId.make("subagent-1"),
            origin: "app_owned",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("remote"),
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("boat"),
              threadId: ThreadId.make("remote-child"),
              label: "Boat",
            },
            prompt: "",
            result: null,
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />
  );
  await using screen = await render(view(true));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const filter = dialog.getByRole("button", { name: /Blocking only/ });
  await filter.click();
  await expect.element(dialog.getByText("Preview server")).not.toBeInTheDocument();
  await expect.element(dialog.getByText("Release checks")).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Open subagent" })).toBeVisible();
  await expect.element(dialog.getByText("Release logs")).toBeVisible();
  await expect.element(dialog.getByText("Watching pull request #1")).not.toBeInTheDocument();
  await screen.rerender(view(false));
  await expect.element(dialog.getByText("Release logs")).not.toBeInTheDocument();
  await filter.click();
  await expect.element(dialog.getByText("Preview server")).toBeVisible();
  await expect.element(dialog.getByText("Watching pull request #1")).toBeVisible();
});

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  const view = (width: number) => (
    <div style={{ width }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={backgroundWorkNowItem({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          latestRunBackgroundWake: false,
          tasks: [
            {
              taskId: "shell-task",
              itemId: TurnItemId.make("shell-item"),
              kind: "command",
              description: "sleep 600 && echo done",
              command: "sleep 600 && echo done",
              awaited: true,
            },
          ],
          // A running command whose output can stream, as OpenCode reports a background shell.
          turnItems: [
            {
              id: TurnItemId.make("shell-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: null,
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "sleep 600 && echo done",
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        })}
      />
    </div>
  );
  await using screen = await render(view(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(view(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText("sleep 600 && echo done")).toBeVisible();
  const dialog = page.getByRole("dialog");
  const copy = dialog.getByRole("button", { name: "Copy to clipboard" });
  await expect.element(copy).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(view(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(view(601));

  // Copy the available terminal text, excluding colors, the command and the truncation notice.
  commandOutputAtom = commandOutput("Building…\n\x1b[32mPackaging\x1b[0m: 75%\n", true);
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(dialog.getByText("Earlier output not shown")).toBeVisible();
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await copy.click();
  expect(write).toHaveBeenCalledWith("Building…\nPackaging: 75%\n");
  await expect.element(dialog).toBeVisible();
});

it("keeps the visible command output while reading earlier lines and returns to live output", async () => {
  const content = (phase: string) =>
    Array.from({ length: 70 }, (_, index) => `${phase}: packaging chunk ${index + 1}`).join("\n");
  const view = (atom: ReturnType<typeof commandOutput>) => (
    <div className="font-mono text-xs whitespace-pre-wrap">
      <CommandOutputPanel
        source={() => atom}
        environmentId={EnvironmentId.make("test")}
        threadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("shell-item")}
      />
    </div>
  );
  await using screen = await render(view(commandOutput(content("Build"))));
  const output = screen.getByText(/Build: packaging chunk 1/).element();
  expect(output.scrollTop).toBeGreaterThan(0);
  output.scrollTop = 0;
  const jump = screen.getByRole("button", { name: "Jump to latest" });
  await expect.element(jump).toBeVisible();
  await screen.rerender(view(commandOutput(content("Deploy"), true)));
  expect(output.scrollTop).toBe(0);
  expect(output.textContent).toContain("Build: packaging chunk 1");
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy to clipboard" }).click();
  expect(write).toHaveBeenCalledWith(content("Build"));
  await jump.click();
  await expect.element(jump).not.toBeInTheDocument();
  expect(output.textContent).toContain("Deploy: packaging chunk 70");
  expect(output.scrollTop).toBeGreaterThan(0);
  output.scrollTop = 0;
  await expect.element(jump).toBeVisible();
  output.scrollTop = output.scrollHeight;
  await expect.element(jump).not.toBeInTheDocument();
});
