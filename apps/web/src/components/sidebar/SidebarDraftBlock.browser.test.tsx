import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Profiler, useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";
import type { VoiceInputSessionSnapshot } from "../../speech/voiceInputSession";

const dictation = {
  snapshot: null as VoiceInputSessionSnapshot | null,
  listeners: new Set<() => void>(),
  set(snapshot: VoiceInputSessionSnapshot | null) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  },
};
vi.mock(import("../../speech/voiceInputSession"), async (original) => ({
  ...(await original()),
  useActiveDictation: () =>
    useSyncExternalStore(
      (listener) => {
        dictation.listeners.add(listener);
        return () => dictation.listeners.delete(listener);
      },
      () => dictation.snapshot,
    ),
}));

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
  projectDisplayNameByKey?: ReadonlyMap<string, string>;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      routeDraftComposer={routeDraftComposer}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectByKey={new Map()}
      projectDisplayNameByKey={props.projectDisplayNameByKey ?? new Map()}
      routeDraftId={routeDraftId}
      layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
    />
  );
}

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("lists an empty draft while voice input records into it", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.setState(initial, true);
      dictation.set(null);
    },
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("voice-draft-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("voice-draft-project"));
  const draftId = DraftId.make("voice-draft");
  await act(() =>
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId: ThreadId.make("voice") }),
  );
  await using screen = await render(
    <ul>
      <DraftBlock routeDraftId={draftId} />
    </ul>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  const target = {
    ownerKey: draftId,
    label: null,
    persistent: true,
    open: null,
    readDraft: () => null,
    commitDraft: () => {},
    readContext: () => ({}) as never,
  };
  await act(() =>
    dictation.set({
      state: { phase: "recording", error: null, errorAction: null },
      target,
      recordingStartedAt: 0,
    }),
  );
  await expect.element(row).toHaveAccessibleName("Recording, Unsent draft");

  await act(() =>
    dictation.set({
      state: { phase: "transcribing", error: null, errorAction: null },
      target,
      recordingStartedAt: null,
    }),
  );
  await expect.element(row).toHaveAccessibleName("Transcribing…, Unsent draft");

  // The transcript lands, then dictation ends and the open draft's row refreshes once.
  await act(() => initial.setPrompt(draftId, "Dictated words"));
  await act(() => dictation.set(null));
  await expect.element(row).toHaveAccessibleName("Dictated words, Unsent draft");
});

it("lays a right-to-left project name out right to left above the draft preview", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-rtl-environment");
  const projectId = ProjectId.make("draft-rtl-project");
  const draftId = DraftId.make("draft-rtl");
  const projectName = "مشروع الموقع الجديد";
  await using screen = await render(
    <ul>
      <DraftBlock
        projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, projectName]])}
      />
    </ul>,
  );

  await act(() => {
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
      threadId: ThreadId.make("draft-rtl-thread"),
    });
    initial.setPrompt(draftId, "Plan the launch");
  });

  await expect.element(screen.getByText(projectName)).toHaveAttribute("dir", "rtl");
});

it("does not re-render while typing in the open draft", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("open-draft-environment");
  const draftId = DraftId.make("open-draft");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("open-draft-project")),
    draftId,
    { threadId: ThreadId.make("open-draft-thread") },
  );
  initial.setPrompt(draftId, "Frozen preview");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock routeDraftId={draftId} />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");

  const rendersBeforeTyping = onRender.mock.calls.length;
  await act(() => initial.setPrompt(draftId, "Frozen preview, now edited"));
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeTyping);
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");
});
