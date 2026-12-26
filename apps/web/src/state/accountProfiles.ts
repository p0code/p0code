import {
  AccountProfileId,
  type ContextMenuItem,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import {
  nextAccountProfile,
  type ProfileFilteringSettings,
  projectAccountProfile,
  threadAccountProfileMove,
} from "@t3tools/shared/accountProfiles";

import { createAccountProfileShortcutSwitcher } from "../accountProfileShortcuts";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPrimaryEnvironmentId } from "./environments";
import { environmentProjects, readEffectiveAccountProfileSettings } from "./projects";
import { serverEnvironment } from "./server";

/**
 * Quick switches act on the primary environment: it holds the accounts on this machine.
 * AccountProfileSyncCoordinator spreads the switch to the other connected environments.
 */
function readPrimaryAccountProfiles() {
  const environmentId = readPrimaryEnvironmentId();
  const settings =
    environmentId === null
      ? null
      : appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
  return environmentId === null || settings == null ? null : { environmentId, settings };
}

const switchingEnvironments = new Set<EnvironmentId>();

export async function setActiveAccountProfile(
  environmentId: EnvironmentId,
  activeAccountProfileId: AccountProfileId,
) {
  if (switchingEnvironments.has(environmentId)) return;
  switchingEnvironments.add(environmentId);
  try {
    await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { activeAccountProfileId } } },
      { label: "switch account profile", reportFailure: true },
    );
  } finally {
    switchingEnvironments.delete(environmentId);
  }
}

/** Browser-style profile shortcuts (previous/next, 1-8, last); the same switch as the sidebar menu. */
export const accountProfileShortcutSwitcher = createAccountProfileShortcutSwitcher({
  read: readPrimaryAccountProfiles,
  select: setActiveAccountProfile,
});

export function cycleAccountProfile() {
  const current = readPrimaryAccountProfiles();
  const next = current === null ? undefined : nextAccountProfile(current.settings);
  if (current === null || next === undefined) return;
  void setActiveAccountProfile(current.environmentId, next.id);
}

/** The profiles a project can be filed under and its current one; null when there is nothing to pick. */
export function projectAccountProfileChoices(
  settings: ProfileFilteringSettings | null | undefined,
  projectId: ProjectId,
) {
  if (settings == null || settings.accountProfiles.length < 2) return null;
  return {
    profiles: settings.accountProfiles,
    assignedId: projectAccountProfile(settings, projectId)?.id ?? null,
  };
}

export function readProjectAccountProfileChoices(projectRef: ScopedProjectRef) {
  return projectAccountProfileChoices(
    readEffectiveAccountProfileSettings(appAtomRegistry, projectRef.environmentId),
    projectRef.projectId,
  );
}

/**
 * Files projects under a profile. Uses the effective profiles (primary's when available) so moving
 * a remote project works even before profile sync lands.
 */
export async function setProjectAccountProfile(
  projectRefs: ReadonlyArray<ScopedProjectRef>,
  profileId: AccountProfileId,
) {
  const byEnvironment = new Map<EnvironmentId, ScopedProjectRef[]>();
  for (const projectRef of projectRefs) {
    byEnvironment.set(projectRef.environmentId, [
      ...(byEnvironment.get(projectRef.environmentId) ?? []),
      projectRef,
    ]);
  }
  await Promise.all(
    [...byEnvironment].map(([environmentId, refs]) => {
      const settings = readEffectiveAccountProfileSettings(appAtomRegistry, environmentId);
      if (!settings?.accountProfiles.some((profile) => profile.id === profileId)) {
        return undefined;
      }
      return runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        {
          environmentId,
          input: {
            patch: {
              projectAccountProfileIds: Object.fromEntries(
                refs.map((projectRef) => [projectRef.projectId, profileId]),
              ),
            },
          },
        },
        { label: "move project to account profile", reportFailure: true },
      );
    }),
  );
}

type AccountProfileChoices = NonNullable<ReturnType<typeof projectAccountProfileChoices>> & {
  /** Set by thread menus; "project" means the pick moves the thread's whole project. */
  readonly scope?: "thread" | "project";
};

/**
 * The thread's "Move to profile" choices. A "No project" thread moves on its own; a thread in a
 * regular project follows that project, so its menu moves the project.
 */
export function readThreadAccountProfileChoices(
  threadRef: ScopedThreadRef,
  projectId: ProjectId | null,
): AccountProfileChoices | null {
  const project =
    projectId === null
      ? null
      : appAtomRegistry.get(
          environmentProjects.projectAtom({ environmentId: threadRef.environmentId, projectId }),
        );
  return (
    threadAccountProfileMove(
      readEffectiveAccountProfileSettings(appAtomRegistry, threadRef.environmentId),
      {
        id: threadRef.threadId,
        projectId,
        isScratchProject: project == null ? undefined : project.isScratch === true,
      },
    ) ?? null
  );
}

export async function setThreadAccountProfile(
  threadRef: ScopedThreadRef,
  profileId: AccountProfileId,
) {
  await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: threadRef.environmentId,
      input: {
        patch: readEffectiveAccountProfileSettings(appAtomRegistry, threadRef.environmentId)
          ?.botThreads?.[threadRef.threadId]
          ? { botThreads: { [threadRef.threadId]: { profileId, allowMessages: false } } }
          : { threadAccountProfileIds: { [threadRef.threadId]: profileId } },
      },
    },
    { label: "move thread to account profile", reportFailure: true },
  );
}

type AccountProfileMenuId = "move-to-profile" | `profile:${string}`;

/** A "Move to profile" submenu; read a pick back with `pickedAccountProfile`. */
export function accountProfileMenuItem(
  choices: AccountProfileChoices,
): ContextMenuItem<AccountProfileMenuId> {
  return {
    id: "move-to-profile",
    label:
      choices.scope === "project" ? m(msg("Move project to profile")) : m(msg("Move to profile")),
    children: choices.profiles.map((profile) => ({
      id: `profile:${profile.id}` as const,
      label: profile.name,
      checked: choices.assignedId === profile.id,
    })),
  };
}

/** Puts the submenu before the thread menu's project settings, when there is a choice. */
export function withAccountProfileMenu<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  choices: AccountProfileChoices | null,
): ReadonlyArray<ContextMenuItem<T | AccountProfileMenuId>> {
  if (choices === null) return items;
  const at = items.findIndex((item) => item.id === "project-settings" || item.id === "project");
  const index = at === -1 ? items.length : at;
  return [...items.slice(0, index), accountProfileMenuItem(choices), ...items.slice(index)];
}

export function isAccountProfileMenuId(id: string): id is AccountProfileMenuId {
  return id === "move-to-profile" || id.startsWith("profile:");
}

/** The profile a submenu pick chose, or undefined for the submenu itself. */
export function pickedAccountProfile(id: AccountProfileMenuId): AccountProfileId | undefined {
  if (id === "move-to-profile") return undefined;
  const profileId = id.slice("profile:".length);
  return profileId === "" ? undefined : AccountProfileId.make(profileId);
}
