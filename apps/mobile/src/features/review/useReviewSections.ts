import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { Atom } from "effect/reactivity";
import { useContext, useMemo } from "react";
import { msg, useMessages } from "gt-react-native";

import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
  ThreadId,
} from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";
import { useCheckpointDiff } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentPresentation } from "../../state/presentation";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import { reviewTurnDiffText } from "@t3tools/client-runtime/state/thread-repositories";
import { lastReviewTurnDiffsAtom } from "../../state/reviewTurnDiffs";
import { environmentSession } from "../../state/session";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";
import {
  buildReviewSectionItems,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  resolveReviewSelectedSectionId,
  reviewTurnDiffsBySectionId,
  type ReviewGitSectionKind,
  type ReviewSectionItem,
} from "./reviewModel";
import { setReviewSelectedSectionId, type ReviewCacheForThread } from "./reviewState";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
);
const NO_TURN_DIFFS_ATOM = Atom.make<Readonly<Record<number, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:turn-diffs:null"),
);

function buildCachedReviewSections(input: {
  readonly projection: EnvironmentThread["projection"] | null;
  readonly projectTitle: string | undefined;
  readonly showGitSections: boolean;
  readonly workingTree: ReviewDiffPreviewResult | null;
  readonly workingTreeState: ReturnType<typeof gitSectionState>;
  readonly branchRange: ReviewDiffPreviewResult | null;
  readonly branchRangeState: ReturnType<typeof gitSectionState>;
  readonly lastGitSections: ReadonlyArray<ReviewDiffPreviewSource>;
  readonly lastTurnDiffs: Readonly<Record<number, string>>;
  readonly messages: MessageResolver;
}) {
  const { lastGitSections, projectTitle } = input;
  const readyCheckpoints = getReadyReviewCheckpoints(
    input.projection === null ? [] : deriveThreadCheckpointSummaries(input.projection),
  );
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  const gitSections = (
    [
      ["working-tree", input.workingTree],
      ["branch-range", input.branchRange],
    ] as const
  ).flatMap(([kind, preview]) =>
    (preview?.incomplete ? lastGitSections : (preview?.sources ?? lastGitSections)).filter(
      (source) => source.kind === kind,
    ),
  );
  // Turns show their last answered diff; the active turn's live query overrides it afterwards.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: input.showGitSections ? gitSections : [],
    turnDiffById: reviewTurnDiffsBySectionId(readyCheckpoints, input.lastTurnDiffs),
    gitSectionStates: {
      "working-tree": input.workingTreeState,
      "branch-range": input.branchRangeState,
    },
    ...(projectTitle === undefined ? {} : { rootName: projectTitle }),
    resolve: input.messages,
  });
  return { readyCheckpoints, checkpointBySectionId, cachedSections };
}

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly reviewCache: ReviewCacheForThread;
}) {
  const { environmentId, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const fileAccessSession = useEnvironmentQuery(
    environmentId === undefined ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const fileEnvironment = useEnvironmentPresentation(environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles, isPending: isFileAccessPending } = fileAccess;
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const { selectedThreadProject } = useThreadSelection();
  const atomRegistry = useContext(RegistryContext);
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles && enabled && environmentId !== undefined && selectedThreadCwd !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd: selectedThreadCwd, sourceKind },
        })
      : null;
  const gitStatus = useEnvironmentQuery(
    enabled && environmentId !== undefined && selectedThreadCwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd: selectedThreadCwd } })
      : null,
  );
  const workingTreeQuery = diffPreviewQuery("working-tree");
  const statusRevision = workingTreeStatusRevision(gitStatus.data);
  const workingTreePreview = useEnvironmentQuery(
    workingTreeQuery &&
      revisionedQuery(
        workingTreeQuery,
        null,
        statusRevision === undefined ? {} : { detail: statusRevision },
      ),
  );
  const branchPreview = useEnvironmentQuery(diffPreviewQuery("branch-range"));
  const lastGitSections = useAtomValue(
    environmentId !== undefined && selectedThreadCwd !== null
      ? lastReviewGitSectionsAtom(environmentId, selectedThreadCwd)
      : NO_GIT_SECTIONS_ATOM,
  );

  const lastTurnDiffs = useAtomValue(
    environmentId !== undefined && threadId !== undefined
      ? lastReviewTurnDiffsAtom(environmentId, threadId)
      : NO_TURN_DIFFS_ATOM,
  );

  const projection = selectedThread?.projection ?? null;
  const projectTitle = selectedThreadProject?.title;
  const showGitSections = canReadFiles || isFileAccessPending;
  const workingTree = workingTreePreview.data;
  const workingTreeState = gitSectionState(isFileAccessPending, workingTreePreview);
  const branchRange = branchPreview.data;
  const branchRangeState = gitSectionState(isFileAccessPending, branchPreview);
  // React Compiler cannot cache these on its own, as they are read again after a later hook. New
  // sections on every render make each scroll of the diff prepare it again.
  const { readyCheckpoints, checkpointBySectionId, cachedSections } = useMemo(
    () =>
      buildCachedReviewSections({
        projection,
        projectTitle,
        showGitSections,
        workingTree,
        workingTreeState,
        branchRange,
        branchRangeState,
        lastGitSections,
        lastTurnDiffs,
        messages,
      }),
    [
      projection,
      projectTitle,
      showGitSections,
      workingTree,
      workingTreeState,
      branchRange,
      branchRangeState,
      lastGitSections,
      lastTurnDiffs,
      messages,
    ],
  );
  const selectedSectionId = resolveReviewSelectedSectionId(
    cachedSections,
    reviewCache.selectedSectionId,
  );

  const selectedCheckpoint =
    selectedSectionId === null ? undefined : checkpointBySectionId.get(selectedSectionId);
  const activeCheckpoint = selectedCheckpoint ?? readyCheckpoints[0] ?? null;
  const activeSectionId = activeCheckpoint
    ? getReviewSectionIdForCheckpoint(activeCheckpoint)
    : null;
  const activeTurnDiff = useCheckpointDiff({
    environmentId: enabled ? (environmentId ?? null) : null,
    threadId: enabled ? (threadId ?? null) : null,
    fromTurnCount:
      enabled && activeCheckpoint ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1) : null,
    toTurnCount: enabled ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace: false,
  });
  const { data: activeTurnDiffData, isPending: isActiveTurnDiffPending } = activeTurnDiff;
  const activeTurnDiffText = useMemo(
    () => (activeTurnDiffData == null ? null : reviewTurnDiffText(activeTurnDiffData)),
    [activeTurnDiffData],
  );

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiffText ?? section.diff,
            isLoading: isActiveTurnDiffPending,
          }
        : section;
    }
    // Keep the selected section while its grant loads, without displaying cached host files.
    return isFileAccessPending ? { ...section, diff: null, isLoading: true } : section;
  });
  const selectedSection =
    reviewSections.find((section) => section.id === selectedSectionId) ?? null;

  const selectedGitPreview =
    selectedSection?.kind === "working-tree"
      ? workingTreePreview
      : selectedSection?.kind === "branch-range"
        ? branchPreview
        : null;

  const refreshSelectedSection = async () => {
    if (!enabled) {
      return;
    }
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      return;
    }
    if (environmentId !== undefined && selectedThreadCwd !== null) {
      const refreshedKinds =
        selectedSection?.kind === "working-tree" || selectedSection?.kind === "branch-range"
          ? [selectedSection.kind]
          : (["working-tree", "branch-range"] as const);
      for (const sourceKind of refreshedKinds) {
        reviewEnvironment.markDiffPreviewUserRefresh(atomRegistry, {
          environmentId,
          input: { cwd: selectedThreadCwd, sourceKind },
        });
      }
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else {
      workingTreePreview.refresh();
      branchPreview.refresh();
    }
  };

  const selectSection = (sectionId: string) => {
    if (reviewCache.threadKey) {
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
  };

  return {
    error:
      (selectedSection?.kind === "turn"
        ? activeTurnDiff.error
        : (selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !isFileAccessPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
  };
}

function gitSectionState(
  isFileAccessPending: boolean,
  preview: { readonly isPending: boolean; readonly error: string | null },
) {
  if (isFileAccessPending || preview.isPending) return "loading";
  return preview.error === null ? null : "failed";
}
