import "~/index.css";

import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { commands, page, userEvent } from "vite-plus/test/browser";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { sendComposerToBox } from "./sendComposerToBox";

const boxesMock = vi.hoisted(() => ({
  send: vi.fn<typeof sendComposerToBox>(),
  release: vi.fn(),
  nextAttempt: 0,
}));
vi.mock("../../lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: boxesMock.release }));
vi.mock("./sendComposerToBox", () => ({
  sendComposerToBox: boxesMock.send,
  newBoxLaunchAttempt: () => {
    const id = ++boxesMock.nextAttempt;
    return {
      commandId: CommandId.make(`fixture-command-${id}`),
      threadId: ThreadId.make(`fixture-thread-${id}`),
      messageId: MessageId.make(`fixture-message-${id}`),
    };
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      { environmentId: "local", label: "Studio laptop", connection: { phase: "connected" } },
      { environmentId: "remote", label: "Build box", connection: { phase: "connected" } },
      { environmentId: "offline", label: "Travel laptop", connection: { phase: "offline" } },
    ],
  }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set(["local", "remote"]),
}));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/entities", () => ({ useProfileHiddenEnvironmentIds: () => new Set() }));

vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

import { CollapsedComposerStopAction, ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { useBoxesSending } from "./ComposerBoxesSend";

function BoxesBusyProbe({ target }: { target: ReturnType<typeof scopeThreadRef> }) {
  return <output aria-label="Boxes busy">{String(useBoxesSending(target))}</output>;
}

const pendingQuestion = {
  questionIndex: 0,
  isLastQuestion: true,
  canAdvance: true,
  isResponding: false,
  isComplete: true,
};

let boxesFixture = 0;
function boxesSetup() {
  boxesMock.send.mockReset();
  boxesMock.release.mockReset();
  boxesMock.nextAttempt = 0;
  const target = scopeThreadRef(
    EnvironmentId.make("local"),
    ThreadId.make(`fixture-${++boxesFixture}`),
  );
  useComposerDraftStore.getState().setPrompt(target, "Review the fixture project");
  return {
    ...setup(),
    isRunning: false,
    canInterrupt: false,
    hasSendableContent: true,
    sendToBoxes: {
      environmentId: EnvironmentId.make("local"),
      projectId: null,
      draftTarget: target,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" },
      driver: ProviderDriverKind.make("codex"),
      runtimeMode: "approval-required" as const,
    },
  };
}

it.each(["hold", "touch", "right-click", "keyboard"] as const)(
  "opens Send to boxes with %s without submitting",
  async (gesture) => {
    const props = boxesSetup();
    const submitted = vi.fn();
    await using screen = await render(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submitted();
        }}
      >
        <ComposerPrimaryActions {...props} />
      </form>,
    );
    using _timers = fakeTimers();
    const button = screen.getByRole("button", { name: "Submit message" }).element();
    if (gesture === "hold") {
      await screen.getByRole("button", { name: "Submit message" }).hover();
      await commands.pointerDown();
      await act(() => vi.advanceTimersByTime(500));
      await commands.pointerUp();
    } else if (gesture === "touch") {
      await act(() =>
        button.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerType: "touch",
          }),
        ),
      );
      await act(() => vi.advanceTimersByTime(500));
      await act(() => {
        button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        (button as HTMLButtonElement).click();
      });
    } else if (gesture === "right-click") {
      await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
    } else {
      await act(() => (button as HTMLButtonElement).focus());
      await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    }
    await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
    expect(document.querySelector('[data-chat-composer-floating-layer="true"]')).not.toBeNull();
    await expect.element(page.getByRole("checkbox", { name: "Studio laptop" })).toBeChecked();
    await expect.element(page.getByRole("checkbox", { name: "Travel laptop" })).toBeDisabled();
    expect(submitted).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(boxesMock.send).not.toHaveBeenCalled();
  },
);

it("keeps a plain click sending normally and cancels a short press", async () => {
  const props = boxesSetup();
  const submitted = vi.fn();
  await using screen = await render(
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submitted();
      }}
    >
      <ComposerPrimaryActions {...props} />
    </form>,
  );
  using _timers = fakeTimers();
  const button = screen
    .getByRole("button", { name: "Submit message" })
    .element() as HTMLButtonElement;
  await act(() => {
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    button.click();
  });
  await act(() => vi.advanceTimersByTime(500));
  expect(props.onSubmitMessage).toHaveBeenCalledOnce();
  expect(submitted).toHaveBeenCalledOnce();
  expect(page.getByRole("dialog", { name: "Send to boxes" }).query()).toBeNull();
});

it("opens the collapsed mobile Send menu on touch hold and preserves its results when Stop replaces Send", async () => {
  const props = boxesSetup();
  boxesMock.send.mockResolvedValue({
    threadId: ThreadId.make("collapsed-opened"),
    project: "Fixture",
    scratch: false,
    model: "fixture-model",
    provider: "Codex",
    skippedAttachments: 0,
  });
  const view = (hasSendableContent: boolean) => (
    <CollapsedComposerStopAction
      canOperateThread
      canInterrupt
      runId="fixture-run"
      hasSendableContent={hasSendableContent}
      isEditingQueuedMessage={false}
      onInterrupt={props.onInterrupt}
      sendToBoxes={props.sendToBoxes}
    >
      <button type="button" onClick={props.onSubmitMessage} aria-label="Send message">
        Send
      </button>
    </CollapsedComposerStopAction>
  );
  await using screen = await render(view(true));
  using timers = fakeTimers();
  const button = screen
    .getByRole("button", { name: "Send message" })
    .element() as HTMLButtonElement;
  await act(() =>
    button.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "touch" }),
    ),
  );
  await act(() => vi.advanceTimersByTime(500));
  await act(() => {
    button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    button.click();
  });
  timers[Symbol.dispose]();
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(props.onSubmitMessage).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await screen.rerender(view(false));
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeVisible();
});

it("retries a recorded rejection with fresh ids while retaining ids for an uncertain failure", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture launch rejected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture launch rejected")).toBeVisible();
  const firstAttempt = boxesMock.send.mock.calls[0]![3];
  boxesMock.send
    .mockRejectedValueOnce({
      _tag: "OrchestrationV2ThreadLaunchError",
      cause: {
        _tag: "ThreadLaunchError",
        cause: { _tag: "OrchestratorCommandPreviouslyRejectedError" },
      },
    })
    .mockResolvedValueOnce({
      threadId: ThreadId.make("retry-opened"),
      project: "Fixture",
      scratch: false,
      model: "fixture-model",
      provider: "Codex",
      skippedAttachments: 0,
    });
  await page.getByRole("button", { name: "Retry failed boxes" }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  expect(boxesMock.send.mock.calls[1]![3]).toBe(firstAttempt);
  expect(boxesMock.send.mock.calls[2]![3].commandId).not.toBe(firstAttempt.commandId);
});

it("keeps failed results after closing the menu, retries with current settings, and revokes image previews", async () => {
  const props = boxesSetup();
  using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  useComposerDraftStore.getState().addImages(props.sendToBoxes.draftTarget, [
    {
      type: "image" as const,
      id: "fixture-image",
      name: "fixture.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUrl: "blob:fixture-image",
      file: new File(["fixture"], "fixture.png", { type: "image/png" }),
    },
  ]);
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  expect(revoke).not.toHaveBeenCalledWith("blob:fixture-image");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await screen.rerender(<ComposerPrimaryActions {...props} hasSendableContent={false} canResume />);
  expect(page.getByRole("button", { name: "Resume thread" }).query()).toBeNull();
  await act(() =>
    screen
      .getByRole("button", { name: "Submit message" })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
  );
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  const updated = {
    ...props,
    sendToBoxes: {
      ...props.sendToBoxes,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "updated-model",
      },
    },
  };
  await screen.rerender(<ComposerPrimaryActions {...updated} />);
  boxesMock.send.mockResolvedValueOnce({
    threadId: ThreadId.make("retry-opened"),
    project: "Fixture",
    scratch: false,
    model: "updated-model",
    provider: "Codex",
    skippedAttachments: 0,
  });
  await page.getByRole("button", { name: "Retry failed boxes" }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  expect(boxesMock.send.mock.calls[1]![0].modelSelection.model).toBe("updated-model");
  expect(revoke).toHaveBeenCalledWith("blob:fixture-image");
});

it("drops a stale batch when the menu opens for another draft", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  const otherTarget = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("other-fixture"));
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      sendToBoxes={{ ...props.sendToBoxes, draftTarget: otherTarget }}
    />,
  );
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(page.getByText("Fixture box disconnected").query()).toBeNull();
  expect(page.getByRole("button", { name: "Retry failed boxes" }).query()).toBeNull();
});

it("lets a plain click submit again after a keyboard-opened menu closes", async () => {
  const props = boxesSetup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  const button = screen.getByRole("button", { name: "Submit message" });
  await act(() => button.element().focus());
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await button.click();
  expect(props.onSubmitMessage).toHaveBeenCalledOnce();
});

it("sends the same prompt again after a finished batch", async () => {
  const props = boxesSetup();
  boxesMock.send.mockResolvedValue({
    threadId: ThreadId.make("again-opened"),
    project: "Fixture",
    scratch: false,
    model: "fixture-model",
    provider: "Codex",
    skippedAttachments: 0,
  });
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  useComposerDraftStore
    .getState()
    .setPrompt(props.sendToBoxes.draftTarget, "Review the fixture project");
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(page.getByRole("link", { name: "Open thread" }).query()).toBeNull();
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  expect(boxesMock.send).toHaveBeenCalledTimes(2);
});

it("drops failed results eagerly when the prompt is deleted", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  useComposerDraftStore.getState().setPrompt(props.sendToBoxes.draftTarget, "");
  await screen.rerender(<ComposerPrimaryActions {...props} hasSendableContent={false} canResume />);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
});

it("reuses the uncertain launch attempt after remounting", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  const firstAttempt = boxesMock.send.mock.calls[0]![3];
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      pendingAction={{
        questionIndex: 0,
        isLastQuestion: true,
        canAdvance: true,
        isResponding: false,
        isComplete: true,
      }}
    />,
  );
  await screen.rerender(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  boxesMock.send.mockResolvedValueOnce({
    threadId: firstAttempt.threadId,
    project: "Fixture",
    scratch: false,
    model: "fixture-model",
    provider: "Codex",
    skippedAttachments: 0,
  });
  await page.getByRole("button", { name: "Retry failed boxes" }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  expect(boxesMock.send.mock.calls[1]![3]).toBe(firstAttempt);
});

it("keeps the composer busy while a box send outlives its control, then shows the result", async () => {
  const props = boxesSetup();
  let fail!: (error: Error) => void;
  boxesMock.send.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  const view = (pendingAction: typeof pendingQuestion | null) => (
    <>
      <ComposerPrimaryActions {...props} pendingAction={pendingAction} />
      <BoxesBusyProbe target={props.sendToBoxes.draftTarget} />
    </>
  );
  await using screen = await render(view(null));
  const busy = screen.getByRole("status", { name: "Boxes busy" });
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(busy).toHaveTextContent("true");
  await screen.rerender(view(pendingQuestion));
  await expect.element(busy).toHaveTextContent("true");
  await screen.rerender(view(null));
  await act(() => fail(new Error("Fixture box disconnected")));
  await expect.element(busy).toHaveTextContent("false");
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await page.getByRole("button", { name: "Discard results" }).click();
});

it("drops a pending retry when newer content is deleted while the control is unmounted", async () => {
  const props = boxesSetup();
  const target = props.sendToBoxes.draftTarget;
  let fail!: (error: Error) => void;
  boxesMock.send.mockImplementation((_input, id) =>
    id === "local"
      ? Promise.resolve({
          threadId: ThreadId.make("latched-local"),
          project: "Fixture project",
          scratch: false,
          model: "fixture-model",
          provider: "Codex",
          skippedAttachments: 0,
        })
      : new Promise((_resolve, reject) => {
          fail = reject;
        }),
  );
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Select all online" }).click();
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await screen.rerender(<ComposerPrimaryActions {...props} pendingAction={pendingQuestion} />);
  await act(() => useComposerDraftStore.getState().setPrompt(target, "A newer prompt"));
  await act(() => useComposerDraftStore.getState().setPrompt(target, ""));
  await screen.rerender(<ComposerPrimaryActions {...props} />);
  await act(() => fail(new Error("Fixture box disconnected")));
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(page.getByText("Fixture box disconnected").query()).toBeNull();
  expect(page.getByRole("button", { name: "Retry failed boxes" }).query()).toBeNull();
});

it("keeps the box selection across a remount before the first send", async () => {
  const props = boxesSetup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("checkbox", { name: "Build box" }).click();
  await expect.element(page.getByRole("checkbox", { name: "Build box" })).toBeChecked();
  await screen.rerender(<ComposerPrimaryActions {...props} pendingAction={pendingQuestion} />);
  await screen.rerender(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await expect.element(page.getByRole("checkbox", { name: "Build box" })).toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: "Studio laptop" })).toBeChecked();
});

it("keeps failed results reachable behind Stop after the collapsed action remounts", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  const view = (hasSendableContent: boolean) => (
    <CollapsedComposerStopAction
      canOperateThread
      canInterrupt
      runId="fixture-run"
      hasSendableContent={hasSendableContent}
      isEditingQueuedMessage={false}
      onInterrupt={props.onInterrupt}
      sendToBoxes={props.sendToBoxes}
    >
      <button type="button" onClick={props.onSubmitMessage} aria-label="Send message">
        Send
      </button>
    </CollapsedComposerStopAction>
  );
  {
    await using first = await render(view(true));
    await first.getByRole("button", { name: "Send message" }).click({ button: "right" });
    await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
    await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  }
  await using screen = await render(view(false));
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await screen.getByRole("button", { name: "Send message" }).click({ button: "right" });
  await expect.element(page.getByRole("button", { name: "Retry failed boxes" })).toBeVisible();
  await page.getByRole("button", { name: "Discard results" }).click();
});

it("restores partial results after remounting", async () => {
  const props = boxesSetup();
  boxesMock.send.mockImplementation((_input, id) =>
    id === "local"
      ? Promise.resolve({
          threadId: ThreadId.make("restored-local"),
          project: "Fixture project",
          scratch: false,
          model: "fixture-model",
          provider: "Codex",
          skippedAttachments: 0,
        })
      : Promise.reject(new Error("Fixture box disconnected")),
  );
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Select all online" }).click();
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      pendingAction={{
        questionIndex: 0,
        isLastQuestion: true,
        canAdvance: true,
        isResponding: false,
        isComplete: true,
      }}
    />,
  );
  await screen.rerender(
    <ComposerPrimaryActions {...props} hasSendableContent={false} isRunning canInterrupt />,
  );
  expect(screen.getByRole("button", { name: "Stop generation" }).query()).not.toBeNull();
  await screen.getByRole("button", { name: "Steer message" }).click({ button: "right" });
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await page.getByRole("button", { name: "Discard results" }).click();
});

it("sends selected online boxes independently, clears once, and retries only the failed box", async () => {
  const props = boxesSetup();
  const file = {
    type: "file" as const,
    id: "fixture-file",
    name: "fixture.txt",
    mimeType: "text/plain",
    sizeBytes: 1,
    file: null,
  };
  useComposerDraftStore
    .getState()
    .addFiles(props.sendToBoxes.draftTarget, [file], { appendReference: false });
  const local = Promise.withResolvers<Awaited<ReturnType<typeof sendComposerToBox>>>();
  const remote = Promise.withResolvers<Awaited<ReturnType<typeof sendComposerToBox>>>();
  boxesMock.send.mockImplementation((_input, id) =>
    id === "local" ? local.promise : remote.promise,
  );
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await act(() =>
    screen
      .getByRole("button", { name: "Submit message" })
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
  );
  await page.getByRole("checkbox", { name: "Build box" }).click();
  await page.getByRole("checkbox", { name: "Build box" }).click();
  await expect.element(page.getByRole("checkbox", { name: "Build box" })).not.toBeChecked();
  await page.getByRole("button", { name: "Select all online" }).click();
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  expect(boxesMock.send.mock.calls.map((call) => call[1])).toEqual(["local", "remote"]);
  await act(() =>
    local.resolve({
      threadId: ThreadId.make("opened-local"),
      project: "Fixture project",
      scratch: false,
      model: "fixture-model",
      provider: "Codex",
      skippedAttachments: 0,
    }),
  );
  await expect.element(page.getByRole("link", { name: "Open thread" })).toBeVisible();
  await screen.rerender(<ComposerPrimaryActions {...props} hasSendableContent={false} canResume />);
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(props.sendToBoxes.draftTarget)?.prompt ?? "",
  ).toBe("");
  useComposerDraftStore
    .getState()
    .setPrompt(props.sendToBoxes.draftTarget, "Keep this newer prompt");
  useComposerDraftStore
    .getState()
    .addFiles(props.sendToBoxes.draftTarget, [file], { appendReference: false });
  await act(() => remote.reject(new Error("Fixture box disconnected")));
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  expect(boxesMock.release).not.toHaveBeenCalled();
  expect(boxesMock.release.mock.calls.flat(2)).not.toContainEqual(
    expect.objectContaining({ id: file.id }),
  );
  expect(
    useComposerDraftStore.getState().getComposerDraft(props.sendToBoxes.draftTarget)?.prompt,
  ).toBe("Keep this newer prompt");
  const firstAttempt = boxesMock.send.mock.calls[1]![3];
  boxesMock.send.mockResolvedValue({
    threadId: firstAttempt.threadId,
    project: "No project",
    scratch: true,
    model: "default-model",
    provider: "Replay",
    skippedAttachments: 1,
  });
  await page.getByRole("button", { name: "Retry failed boxes" }).click();
  expect(boxesMock.send).toHaveBeenCalledTimes(3);
  expect(boxesMock.send.mock.calls[2]![3]).toBe(firstAttempt);
  await expect.element(page.getByText("Scratch thread", { exact: false })).toBeVisible();
  expect(page.getByRole("link", { name: "Open thread" }).elements()).toHaveLength(2);
  expect(boxesMock.release).toHaveBeenCalled();
  expect(boxesMock.release.mock.calls.flat(2)).not.toContainEqual(
    expect.objectContaining({ id: file.id }),
  );
});

it("discards failed results so Resume returns", async () => {
  const props = boxesSetup();
  boxesMock.send.mockRejectedValueOnce(new Error("Fixture box disconnected"));
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  await screen.getByRole("button", { name: "Submit message" }).click({ button: "right" });
  await page.getByRole("button", { name: "Send to boxes", exact: true }).click();
  await expect.element(page.getByText("Fixture box disconnected")).toBeVisible();
  await page.getByRole("button", { name: "Discard results" }).click();
  await screen.rerender(<ComposerPrimaryActions {...props} hasSendableContent={false} canResume />);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
});

it("opens Send to boxes on hold even when the source send is blocked", async () => {
  const props = boxesSetup();
  await using screen = await render(
    <ComposerPrimaryActions {...props} sendDisabledReason="Fixture blocker" />,
  );
  using _timers = fakeTimers();
  const button = screen.getByRole("button", { name: "Fixture blocker" }).element() as HTMLElement;
  await act(() =>
    button.parentElement!.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
    ),
  );
  await act(() => vi.advanceTimersByTime(500));
  await expect.element(page.getByRole("dialog", { name: "Send to boxes" })).toBeVisible();
  expect(props.onSubmitMessage).not.toHaveBeenCalled();
});

function setup() {
  return {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    canInterrupt: true,
    canResume: false,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: false,
    onPreviousPendingQuestion: vi.fn(),
    onInterrupt: vi.fn(),
    onResume: vi.fn(),
    onSubmitMessage: vi.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
}

it.each(["resume", "draft", "question"] as const)(
  "keeps repeat Stop clicks from reaching the action that replaces it (%s)",
  async (mode) => {
    const props = setup();
    const submit = vi.fn();
    const pendingAction =
      mode === "question"
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null;
    const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerPrimaryActions {...props} pendingAction={pendingAction} {...overrides} />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();
    const stop = screen
      .getByRole("button", { name: "Stop generation" })
      .element() as HTMLButtonElement;
    const { x, y, width, height } = stop.getBoundingClientRect();
    const target = () =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    await act(() => stop.click());
    await act(() =>
      (
        screen.getByRole("button", { name: "Stopping", exact: true }).element() as HTMLButtonElement
      ).click(),
    );
    expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    await screen.rerender(
      view({
        isRunning: false,
        canInterrupt: false,
        canResume: true,
        hasSendableContent: mode === "draft",
      }),
    );
    const action = { resume: "Resume thread", draft: "Submit message", question: "Submit" }[mode];
    expect(screen.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
    expect(target()).toBe(screen.getByRole("button", { name: action, exact: true }).element());
    await act(() => {
      for (let i = 0; i < 20; i++) target()?.click();
    });
    await act(() => vi.advanceTimersByTime(499));
    await act(() => target()?.click());
    expect(props.onResume).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    await act(() => target()?.click());
    expect(
      { resume: props.onResume, draft: props.onSubmitMessage, question: submit }[mode],
    ).toHaveBeenCalledTimes(1);
    await screen.rerender(view());
    expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
  },
);

it("allows retry after ten seconds and protects a late stop", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await act(() => vi.advanceTimersByTime(9_999));
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(
    <ComposerPrimaryActions {...props} isRunning={false} canInterrupt={false} canResume />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
  expect(props.onResume).not.toHaveBeenCalled();
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} runId="first" />);
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(<ComposerPrimaryActions {...props} runId={null} />);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(<ComposerPrimaryActions {...props} runId="second" />);
  expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
});

it("swaps the collapsed composer's send button for Stop while a turn can be stopped", async () => {
  const onInterrupt = vi.fn();
  const onSend = vi.fn();
  const collapsed = (overrides: { canInterrupt?: boolean; hasSendableContent?: boolean } = {}) => (
    <CollapsedComposerStopAction
      canOperateThread
      canInterrupt={overrides.canInterrupt ?? true}
      runId="run"
      hasSendableContent={overrides.hasSendableContent ?? false}
      isEditingQueuedMessage={false}
      onInterrupt={onInterrupt}
    >
      <button type="button" onClick={onSend}>
        Send message
      </button>
    </CollapsedComposerStopAction>
  );
  await using screen = await render(collapsed({ hasSendableContent: true }));
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeVisible();
  await screen.rerender(collapsed());
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  expect(onInterrupt).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(collapsed({ canInterrupt: false }));
  const send = screen.getByRole("button", { name: "Send message" }).element() as HTMLButtonElement;
  await act(() => send.click());
  await act(() => vi.advanceTimersByTime(499));
  await act(() => send.click());
  expect(onSend).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() => send.click());
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Send message" }).element()).toBe(send);
});

it("previews the action the held modifier selects after paste resets shortcut state", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} hasSendableContent />);
  const send = () => screen.getByRole("button", { name: /(Steer|Queue) message/ }).element();
  const modifier = navigator.platform.toLowerCase().includes("mac") ? "metaKey" : "ctrlKey";
  const key = modifier === "metaKey" ? "Meta" : "Control";

  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    window.dispatchEvent(new Event("paste"));
    send().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, [modifier]: true }));
  });
  expect(send()).toHaveAccessibleName("Queue message");

  await act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key })));
  expect(send()).toHaveAccessibleName("Steer message");
});
