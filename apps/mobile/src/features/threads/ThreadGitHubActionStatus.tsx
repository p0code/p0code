import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import type { GitHubActionWatch, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, type Msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOut } from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const NO_THREAD_ATOM = Atom.make<EnvironmentThread | null>(null);
const selectRuns = (thread: EnvironmentThread | null) => thread?.projection.thread.githubActionRuns;
const BAR_SHAPE = { borderRadius: 22, borderCurve: "circular", overflow: "hidden" } as const;

interface RunPresentation {
  readonly label: string | Msg;
  /** Null spins while the run is under way. */
  readonly icon: AppSymbolName | null;
  readonly tint: string;
  readonly failed?: true;
}

const MUTED = "accent-icon-muted";
const FAILED: RunPresentation = {
  label: msg({ context: "CI check status" })`Failed`,
  icon: "xmark.circle",
  tint: "accent-danger-foreground",
  failed: true,
};
const RUNNING: RunPresentation = {
  label: msg({ context: "check status" })`Running`,
  icon: null,
  tint: MUTED,
};
const QUEUED: RunPresentation = {
  label: msg({ context: "check status" })`Queued`,
  icon: "clock",
  tint: MUTED,
};
const ACTION_REQUIRED: RunPresentation = {
  label: msg({ context: "CI check status" })`Action required`,
  icon: "exclamationmark.circle",
  tint: "accent-warning-foreground",
};

function presentation(run: GitHubActionWatch): RunPresentation {
  switch (run.conclusion) {
    case null:
      if (run.status === "checking") return { ...RUNNING, label: msg("Checking…") };
      if (run.status === "waiting" || run.status === "action_required") return ACTION_REQUIRED;
      return run.status === "queued" || run.status === "requested" || run.status === "pending"
        ? QUEUED
        : RUNNING;
    case "success":
      return {
        label: msg({ context: "CI check status" })`Passed`,
        icon: "checkmark.circle",
        tint: "accent-adaptive-emerald-600-400",
      };
    case "failure":
    case "startup_failure":
      return FAILED;
    case "timed_out":
      return { ...FAILED, label: msg({ context: "check status" })`Timed out` };
    case "action_required":
      return ACTION_REQUIRED;
    case "cancelled":
      return {
        label: msg({ context: "CI check status" })`Cancelled`,
        icon: "minus",
        tint: MUTED,
      };
    case "skipped":
      return {
        label: msg({ context: "CI check status" })`Skipped`,
        icon: "slash.circle",
        tint: MUTED,
      };
    case "unavailable":
      return { label: msg("Status unavailable"), icon: "circle.dashed", tint: MUTED };
    case "expired":
      return { label: msg("Tracking expired"), icon: "circle.dashed", tint: MUTED };
    default:
      return {
        label: msg({ context: "check status" })`Completed`,
        icon: "circle.dashed",
        tint: MUTED,
      };
  }
}

/** Tells apart runs of one workflow: by commit, or by run number when they share the commit. */
function runLabels(run: GitHubActionWatch, runs: ReadonlyArray<GitHubActionWatch>) {
  const peers = runs.filter((other) => other !== run && other.name === run.name);
  if (peers.length === 0) return { name: run.name, suffix: null };
  // The watch id identifies the command, not the GitHub run.
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)$/.exec(run.url);
  const source = match ? `${match[1]} #${match[2]}` : run.url;
  const sha = run.headSha.slice(0, 7);
  const detail = run.name === source ? source : `${run.name} · ${source}`;
  const name = sha ? `${detail} · ${sha}` : detail;
  if (sha && !peers.some((other) => other.headSha.startsWith(sha))) return { name, suffix: sha };
  const id = match?.[2];
  if (!id) return { name, suffix: source };
  const tail = id.slice(-5);
  const shorten = id.length > 6 && !peers.some((other) => other.url.endsWith(tail));
  return { name, suffix: shorten ? `#…${tail}` : `#${id}` };
}

/** The GitHub Actions runs this thread waits on, on one line until the user expands it. */
export function ThreadGitHubActionStatus(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly canOperateThread: boolean;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const runs = useAtomValue(
    threadRef === null ? NO_THREAD_ATOM : environmentThreadDetails.threadAtom(threadRef),
    selectRuns,
  );
  const remove = useAtomCommand(threadEnvironment.removeGitHubAction, "stop tracking workflow run");
  const [expanded, setExpanded] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  // A failure is worth the only visible line; otherwise show what is still pending.
  const headline =
    runs?.find((run) => presentation(run).failed) ??
    runs?.find((run) => run.conclusion === null) ??
    runs?.[0];
  if (threadRef === null || runs === undefined || headline === undefined) return null;
  const others = runs.filter((run) => run !== headline);

  const stopTracking = async (watchId: string) => {
    setRemoving((current) => new Set(current).add(watchId));
    const result = await remove({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, watchId },
    });
    if (result._tag === "Success") return;
    setRemoving((current) => new Set([...current].filter((id) => id !== watchId)));
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not stop tracking the workflow run`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };

  return (
    <Animated.View
      className="shrink-0 px-3 pb-2"
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
    >
      <ComposerSurface animateLayout={false} style={BAR_SHAPE}>
        {(expanded ? [headline, ...others] : [headline]).map((run) => {
          const { icon, tint, label } = presentation(run);
          const { name, suffix } = runLabels(run, runs);
          const status = m(label);
          return (
            <View key={run.id} className="min-h-11 flex-row items-center">
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`${name}, ${status}`}
                accessibilityLiveRegion="polite"
                className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2 pl-4 pr-2 active:opacity-70"
                onPress={() => void tryOpenWebLink(run.url)}
              >
                {icon === null ? (
                  <AppActivityIndicator size="small" colorClassName={tint} />
                ) : (
                  <SymbolView name={icon} size={16} tintColorClassName={tint} type="monochrome" />
                )}
                <Text
                  className="min-w-0 shrink font-t3-medium text-sm text-foreground"
                  numberOfLines={1}
                >
                  {run.name}
                </Text>
                {suffix === null ? null : (
                  <Text
                    className="max-w-[40%] shrink-0 font-mono text-xs text-foreground-muted"
                    numberOfLines={1}
                  >
                    {suffix}
                  </Text>
                )}
                <Text className="shrink-0 text-sm text-foreground-muted">{status}</Text>
              </Pressable>
              {run === headline && others.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Other workflow runs: ${{ count: others.length }}`}
                  accessibilityState={{ expanded }}
                  className="h-11 min-w-11 flex-row items-center justify-center gap-1 px-2 active:opacity-70"
                  onPress={() => setExpanded(!expanded)}
                >
                  <Text className="text-sm tabular-nums text-foreground-muted">
                    +{others.length}
                  </Text>
                  <SymbolView
                    name={expanded ? "chevron.down" : "chevron.up"}
                    size={10}
                    tintColorClassName={MUTED}
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
              {props.canOperateThread ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Stop tracking ${{ name }}`}
                  accessibilityState={{ disabled: removing.has(run.id) }}
                  disabled={removing.has(run.id)}
                  className="h-11 w-11 items-center justify-center active:opacity-70 disabled:opacity-45"
                  onPress={() => void stopTracking(run.id)}
                >
                  <SymbolView name="xmark" size={13} tintColorClassName={MUTED} type="monochrome" />
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </ComposerSurface>
    </Animated.View>
  );
}
