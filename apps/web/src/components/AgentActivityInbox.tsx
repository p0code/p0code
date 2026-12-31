import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DeployOverview,
  type EnvironmentId,
  isProviderInstanceAllowedInActiveProfile,
  PROVIDER_DISPLAY_NAMES,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  CircleHelpIcon,
  GaugeIcon,
  InboxIcon,
  RocketIcon,
  ShieldQuestionIcon,
  TerminalIcon,
  UnplugIcon,
} from "lucide-react";
import { useState } from "react";

import { readLoadedDeployOverview } from "../state/deploy";
import type { EnvironmentPresentation } from "../state/environments";
import { useEnvironmentProviders } from "../state/environments";
import { primarySeparatingAccountProfileSettingsAtom } from "../state/projects";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatRelativeTimeLabel } from "../timestampFormat";
import type { Project, Thread } from "../types";
import {
  type AgentThreadActivity,
  collectDeployActivity,
  collectQuotaActivity,
  collectThreadActivity,
} from "./AgentActivityInbox.logic";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";

/** Prefix of this submenu's group values; the palette rebuilds them live while it is open. */
export const AGENT_ACTIVITY_GROUP_PREFIX = "agent-activity:";

const iconClass = (tone: string) => `size-4 ${tone}`;

/**
 * Activity across the active profile's machines. It reads only
 * state the app already holds, and the last group names what that leaves out.
 */
export function useAgentActivityInboxItem(input: {
  /** Threads and projects the active profile shows. */
  readonly threads: ReadonlyArray<Thread>;
  readonly projects: ReadonlyArray<Project>;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  /** Connected environments whose threads this client may act on. */
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly now: number;
}): CommandPaletteSubmenuItem {
  const { threads, projects, environments, writable, now } = input;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const providersByEnvironment = useEnvironmentProviders();
  const primaryProfiles = useAtomValue(primarySeparatingAccountProfileSettingsAtom);
  const connected = environments.filter(({ connection }) => connection.phase === "connected");
  // Taken once per palette opening: subscribing would make the palette refetch deploys.
  const [deployOverviews] = useState(
    () =>
      new Map<EnvironmentId, DeployOverview>(
        connected.flatMap(({ environmentId }) => {
          const overview = readLoadedDeployOverview(environmentId);
          return overview === null ? [] : [[environmentId, overview] as const];
        }),
      ),
  );

  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const projectTitles = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const contextOf = (environmentId: EnvironmentId, projectId: string) =>
    [
      projectTitles.get(`${environmentId}:${projectId}`),
      environments.length > 1 ? labelOf(environmentId) : null,
    ]
      .filter(Boolean)
      .join(" · ");
  const openThread = async (ref: ScopedThreadRef) => {
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const threadItem = (activity: AgentThreadActivity): CommandPaletteActionItem => {
    const { kind, thread, parent, at } = activity;
    const title = thread.title || gt`Untitled thread`;
    const context = contextOf(thread.environmentId, thread.projectId);
    // Keep raw command lines and arguments out of palette text and search.
    const count = thread.pendingBackgroundTasks.filter((task) => task.kind === "command").length;
    const commands =
      count > 0
        ? gt`${plural({ count }, { one: part`${{ count }} command`, other: part`${{ count }} commands` })}`
        : null;
    const reason =
      kind === "limited"
        ? gt`Stopped at a usage limit`
        : kind === "failure"
          ? (thread.runtime?.lastError ?? null)
          : null;
    return {
      kind: "action",
      value: `${AGENT_ACTIVITY_GROUP_PREFIX}thread:${thread.environmentId}:${thread.id}`,
      title,
      description: [
        parent ? gt`Subagent of ${{ parent: parent.title }}` : null,
        context,
        commands,
        reason,
      ]
        .filter(Boolean)
        .join(" · "),
      descriptionBelow: true,
      searchTerms: [
        title,
        context,
        parent?.title ?? "",
        ...(commands ? [commands, "background", "running", "command"] : []),
      ],
      // Thread activity time is not the start time of a running command.
      ...(kind === "command" ? {} : { timestamp: formatRelativeTimeLabel(at, now, m) }),
      icon:
        kind === "command" ? (
          <TerminalIcon className={iconClass("text-info")} />
        ) : kind === "approval" ? (
          <ShieldQuestionIcon className={iconClass("text-warning")} />
        ) : kind === "input" ? (
          <CircleHelpIcon className={iconClass("text-info")} />
        ) : kind === "limited" ? (
          <GaugeIcon className={iconClass("text-warning")} />
        ) : (
          <CircleAlertIcon className={iconClass("text-destructive")} />
        ),
      run: () => openThread(scopeThreadRef(thread.environmentId, thread.id)),
    };
  };

  const threadActivity = collectThreadActivity({
    visible: threads,
    writable,
    now: new Date(now).toISOString(),
  });
  const threadItems = (kind: AgentThreadActivity["kind"]) =>
    threadActivity.filter((activity) => activity.kind === kind).map(threadItem);
  const threadKeys = new Set(threads.map((thread) => `${thread.environmentId}:${thread.id}`));

  const deploys = collectDeployActivity(deployOverviews, new Set(projectTitles.keys()));
  const deployApprovals = deploys.flatMap(({ environmentId, approvals }) =>
    approvals.map((approval): CommandPaletteActionItem => {
      const context = contextOf(environmentId, approval.projectId);
      const target = approval.targetName;
      return {
        kind: "action",
        value: `${AGENT_ACTIVITY_GROUP_PREFIX}deploy-approval:${environmentId}:${approval.id}`,
        title:
          approval.operation === "add-storage"
            ? gt`Add storage to ${{ target }}`
            : approval.operation === "rollback"
              ? gt`Roll back ${{ target }}`
              : gt`Deploy to ${{ target }}`,
        description: context,
        descriptionBelow: true,
        searchTerms: [target, context, "deploy"],
        timestamp: formatRelativeTimeLabel(approval.requestedAt, now, m),
        icon: <RocketIcon className={iconClass("text-warning")} />,
        // Deploy requests are answered in settings, not in the thread that asked.
        run: async () => {
          await navigate({ to: "/settings/deploy", search: { environmentId } });
        },
      };
    }),
  );
  const deployFailures = deploys.flatMap(({ environmentId, failures }) =>
    failures.map((record): CommandPaletteActionItem => {
      const context = contextOf(environmentId, record.projectId);
      const { threadId } = record;
      return {
        kind: "action",
        value: `${AGENT_ACTIVITY_GROUP_PREFIX}deploy:${environmentId}:${record.accountId}:${record.deploymentId}`,
        title: record.targetName,
        description: [context, record.environment, record.branch].filter(Boolean).join(" · "),
        descriptionBelow: true,
        searchTerms: [record.targetName, context, record.branch ?? "", "deploy"],
        timestamp: formatRelativeTimeLabel(record.createdAt, now, m),
        icon: <RocketIcon className={iconClass("text-destructive")} />,
        run: async () => {
          if (threadId !== null && threadKeys.has(`${environmentId}:${threadId}`)) {
            await openThread(scopeThreadRef(environmentId, threadId));
            return;
          }
          await navigate({ to: "/settings/deploy", search: { environmentId } });
        },
      };
    }),
  );

  const quotas = collectQuotaActivity(
    connected.map(({ environmentId, label, serverConfig }) => ({
      environmentId,
      label,
      providers: (providersByEnvironment.get(environmentId) ?? []).filter((provider) =>
        isProviderInstanceAllowedInActiveProfile(
          {
            accountProfiles: serverConfig?.settings.accountProfiles,
            activeAccountProfileId: (primaryProfiles ?? serverConfig?.settings)
              ?.activeAccountProfileId,
          },
          provider.instanceId,
        ),
      ),
    })),
    now,
  ).map(({ account, window }): CommandPaletteActionItem => {
    const provider =
      account.displayName ?? PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
    const used = Math.floor(window.usedPercent);
    return {
      kind: "action",
      value: `${AGENT_ACTIVITY_GROUP_PREFIX}quota:${account.key}`,
      title: gt`${{ provider }}: ${{ used }}% used`,
      description: [window.label, formatResetsIn(window, now, m), account.email]
        .filter(Boolean)
        .join(" · "),
      descriptionBelow: true,
      searchTerms: [provider, window.label, account.email ?? "", "quota", "limit"],
      icon: (
        <GaugeIcon
          className={iconClass(window.usedPercent >= 100 ? "text-destructive" : "text-warning")}
        />
      ),
      run: async () => {
        await navigate({ to: "/usage" });
      },
    };
  });

  const groups: CommandPaletteGroup[] = [
    {
      value: "approvals",
      label: gt`Approvals`,
      items: [...threadItems("approval"), ...deployApprovals],
    },
    { value: "input", label: gt`Input requests`, items: threadItems("input") },
    { value: "failures", label: gt`Failures`, items: threadItems("failure") },
    { value: "deploys", label: gt`Failed deploys`, items: deployFailures },
    { value: "quota", label: gt`Usage limits`, items: [...threadItems("limited"), ...quotas] },
  ].filter((group) => group.items.length > 0);
  const count = groups.reduce((total, group) => total + group.items.length, 0);

  const disabledItem = (
    id: string,
    title: string,
    description?: string,
  ): CommandPaletteActionItem => ({
    kind: "action",
    value: `${AGENT_ACTIVITY_GROUP_PREFIX}${id}`,
    title,
    ...(description === undefined ? {} : { description }),
    searchTerms: [],
    icon:
      description === undefined ? (
        <InboxIcon className={ITEM_ICON_CLASS} />
      ) : (
        <UnplugIcon className={ITEM_ICON_CLASS} />
      ),
    disabled: true,
    run: async () => {},
  });
  // Running commands are informational. They never inflate the "needs you" count.
  const commands = threadItems("command");
  if (commands.length > 0) {
    groups.push({ value: "commands", label: gt`Background work`, items: commands });
  } else if (count === 0) {
    groups.push({
      value: "empty",
      label: "",
      items: [disabledItem("empty", gt`Nothing needs you`)],
    });
  }
  const unchecked = environments.flatMap((environment) => {
    const { environmentId, label, connection, serverConfig } = environment;
    if (connection.phase !== "connected") {
      return [disabledItem(`unchecked:${environmentId}`, label, gt`Not connected`)];
    }
    if (!writable.has(environmentId)) {
      return [disabledItem(`unchecked:${environmentId}`, label, gt`Read-only access`)];
    }
    return serverConfig?.environment.capabilities.plugins === true &&
      !deployOverviews.has(environmentId)
      ? [disabledItem(`unchecked:${environmentId}`, label, gt`Deploy status not loaded`)]
      : [];
  });
  if (unchecked.length > 0) {
    groups.push({ value: "unchecked", label: gt`Not checked`, items: unchecked });
  }

  return {
    kind: "submenu",
    value: "action:agent-activity",
    title: gt`Agent activity`,
    ...(count === 0
      ? {}
      : {
          description: gt`${plural({ count }, { one: part`${{ count }} item needs you`, other: part`${{ count }} items need you` })}`,
        }),
    searchTerms: [
      "inbox",
      "activity",
      "approval",
      "input",
      "failed",
      "error",
      "deploy",
      "quota",
      "limit",
      "attention",
      "background",
      "commands",
      "running",
    ],
    icon: <InboxIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <InboxIcon className={ADDON_ICON_CLASS} />,
    groups: groups.map((group) => ({
      ...group,
      value: AGENT_ACTIVITY_GROUP_PREFIX + group.value,
    })),
  };
}
