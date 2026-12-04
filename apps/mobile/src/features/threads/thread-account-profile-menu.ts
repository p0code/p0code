import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { threadAccountProfileMove } from "@t3tools/shared/accountProfiles";
import { useGT } from "gt-react-native";

import { useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useSettingsWriter } from "../settings/useSettingsWriter";

const PROFILE_PREFIX = "account-profile:";

/**
 * "Move to profile" for a thread row. A "No project" thread moves on its own; a thread in a
 * regular project follows that project, so the item moves the whole project.
 */
export function useThreadAccountProfileMenu(thread: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const writeSettings = useSettingsWriter();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(thread.environmentId));
  const project = useProject(
    thread.projectId === null
      ? null
      : { environmentId: thread.environmentId, projectId: thread.projectId },
  );
  const move = threadAccountProfileMove(settings, {
    id: thread.id,
    projectId: thread.projectId,
    isScratchProject: project === null ? undefined : project.isScratch === true,
  });
  if (move === undefined) return { items: [], handle: (_event: string) => false };

  const items: MenuAction[] = [
    {
      id: "account-profile",
      title: move.scope === "project" ? gt("Move project to profile") : gt("Move to profile"),
      image: "person.crop.circle",
      subactions: move.profiles.map((profile) => ({
        id: `${PROFILE_PREFIX}${profile.id}`,
        title: profile.name,
        state: profile.id === move.assignedId ? ("on" as const) : ("off" as const),
      })),
    },
  ];
  const handle = (event: string) => {
    const profileId = move.profiles.find(
      (profile) => `${PROFILE_PREFIX}${profile.id}` === event,
    )?.id;
    if (profileId === undefined) return false;
    void writeSettings(
      [],
      [
        {
          environmentId: thread.environmentId,
          patch:
            move.scope === "project" && thread.projectId !== null
              ? { projectAccountProfileIds: { [thread.projectId]: profileId } }
              : { threadAccountProfileIds: { [thread.id]: profileId } },
        },
      ],
    );
    return true;
  };
  return { items, handle };
}
