import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  RunId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { makeThreadFixture } from "../../test-fixtures";
import type { ChatMessage } from "../../types";
import { useTimelineRewind } from "./useTimelineRewind";

const mocks = vi.hoisted(() => ({
  waitForThreadShell: vi.fn<(threadRef: ScopedThreadRef) => Promise<boolean>>(),
  revertCheckpoint: vi.fn(async (_value: unknown) => ({ _tag: "Success" as const })),
}));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mocks.revertCheckpoint,
}));

// Rollback only needs these to say the environment is connected and writable.
vi.mock("../../localApi", () => ({ readLocalApi: () => ({}) }));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readEnvironmentScope: () => true,
  readPreparedConnection: () => ({ httpBaseUrl: "http://127.0.0.1" }),
}));

vi.mock("../ChatView.logic", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  waitForRevertedMessage: async (
    _threadRef: unknown,
    _turnCount: number,
    _commandId: unknown,
    revert: () => Promise<void>,
  ) => {
    await revert();
    return [];
  },
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  waitForThreadShell: mocks.waitForThreadShell,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));

const environmentId = EnvironmentId.make("fork-environment");
const sourceThreadId = ThreadId.make("source");
const otherThreadId = ThreadId.make("other");
const sourcePath = `/${environmentId}/${sourceThreadId}`;

function ForkButton({ onFinished }: { onFinished: () => void }) {
  // Like ChatView, the rendered thread follows the committed match, not a pending navigation.
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const routeThreadRef = {
    environmentId,
    threadId: pathname === sourcePath ? sourceThreadId : otherThreadId,
  };
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  const { onForkFromRunStable } = useTimelineRewind({
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread: makeThreadFixture({ ...routeThreadRef, title: "Source chat" }),
    serverProjection: null,
    timelineMessages: [],
    phase: "ready",
    isSendBusy: false,
    isRevertingCheckpoint: false,
    supportsConversationRollback: true,
    activeEnvironmentUnavailable: false,
    activeEnvironmentUnavailableLabel: null,
    promptRef: { current: "" },
    composerRef: { current: null },
    composerDraftTarget: routeThreadRef,
    setThreadError: () => {},
  });
  return (
    <button
      type="button"
      onClick={() =>
        void onForkFromRunStable({ sourceThreadId, runId: RunId.make("reply") }).then(onFinished)
      }
    >
      Fork from this response
    </button>
  );
}

it("opens the response fork when the user stays in its source chat", async () => {
  const finished = Promise.withResolvers<void>();
  mocks.waitForThreadShell.mockResolvedValue(true);
  await using screen = await render(<ForkButton onFinished={finished.resolve} />, {
    router: sourcePath,
  });
  await screen.getByRole("button", { name: "Fork from this response" }).click();
  await finished.promise;

  const [forkRef] = mocks.waitForThreadShell.mock.lastCall!;
  expect(screen.router!.state.location.pathname).toBe(
    `/${forkRef.environmentId}/${forkRef.threadId}`,
  );
});

it("rolls back through the checkpoint command and leaves the composer alone", async () => {
  const threadRef = { environmentId, threadId: sourceThreadId };
  const routeThreadKey = scopedThreadKey(threadRef);
  const messageId = MessageId.make("prompt");
  const message: ChatMessage = {
    id: messageId,
    role: "user",
    text: "Rewrite the parser",
    runId: RunId.make("prompt-run"),
    streaming: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const activeThread = makeThreadFixture({ ...threadRef, title: "Source chat" });
  const resetCursorState = vi.fn();
  const finished = Promise.withResolvers<void>();

  function RollbackButton() {
    const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
    const { onConfirmRevertStable } = useTimelineRewind({
      environmentId,
      routeThreadRef: threadRef,
      routeThreadKey,
      currentRouteThreadKeyRef,
      activeThread,
      serverProjection: null,
      timelineMessages: [message],
      phase: "ready",
      isSendBusy: false,
      isRevertingCheckpoint: false,
      supportsConversationRollback: true,
      activeEnvironmentUnavailable: false,
      activeEnvironmentUnavailableLabel: null,
      promptRef: { current: "" },
      composerRef: {
        current: { resetCursorState } as unknown as NonNullable<
          Parameters<typeof useTimelineRewind>[0]["composerRef"]["current"]
        >,
      },
      composerDraftTarget: threadRef,
      setThreadError: (_threadId, error) => {
        if (error !== null) finished.reject(new Error(error));
      },
    });
    return (
      <button
        type="button"
        onClick={() => {
          onConfirmRevertStable(3, messageId, true, "rollback");
          // The rollback settles once the command resolves and the rewinding flag clears.
          const unsubscribe = useComposerDraftStore.subscribe((store) => {
            if (!store.rewindingThreadKeys.has(routeThreadKey)) {
              unsubscribe();
              finished.resolve();
            }
          });
        }}
      >
        Roll back
      </button>
    );
  }

  await using screen = await render(<RollbackButton />, { router: sourcePath });
  await screen.getByRole("button", { name: "Roll back" }).click();
  await finished.promise;

  expect(mocks.revertCheckpoint).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({ threadId: activeThread.id, turnCount: 3, restoreFiles: true }),
  });
  expect(resetCursorState).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe("");
});
