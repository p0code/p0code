import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useState } from "react";

import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { reportProjectFailure, useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useEnvironment } from "../../state/environments";
import { readProject, useProject, useThreadShell } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project } from "../../types";
import { filterCommandPaletteGroups } from "../CommandPalette.logic";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { useEnvironmentLookups, useSortedProjectGroups } from "../CommandPaletteLookups";
import { buildNewThreadInProjectItems } from "../CommandPaletteProjectItems";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { isProjectPinShortcut } from "../ProjectPinButton";
import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { toastManager } from "../ui/toast";

/** The command palette's project list, for moving one thread. */
export function ThreadProjectPicker(props: {
  readonly thread: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { thread } = props;
  const gt = useGT();
  const m = useMessages();
  const shell = useThreadShell(thread);
  const config = useEnvironment(thread.environmentId)?.serverConfig;
  const isScratch = (project: Project) =>
    isScratchProject(project, config?.scratchWorkspaceRoot, config?.legacyScratchWorkspaceRoots);
  const currentRef = shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null;
  const current = useProject(currentRef);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);

  const moveTo = async (projectId: ProjectId | null) => {
    const result = await move({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
      },
    });
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not change the workspace.`, result);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread moved`,
      description:
        projectId === null
          ? gt`No project`
          : readProject(scopeProjectRef(thread.environmentId, projectId))?.title,
    });
  };

  const groups = pickableProjectGroups(useSortedProjectGroups(environmentLabelById));
  const projectGroupByTargetKey = new Map(
    groups.flatMap((group) =>
      group.memberProjects.map((project) => [`${project.environmentId}:${project.id}`, group]),
    ),
  );
  const projectItems = buildNewThreadInProjectItems({
    // Every project on the thread's machine is its own destination, also when the sidebar groups some.
    entries: groups
      .flatMap(({ memberProjects, pinned }) =>
        memberProjects
          .filter(
            (project) =>
              project.environmentId === thread.environmentId &&
              isPickableProjectMember(project) &&
              (project.id !== shell?.projectId || shell.worktreePath !== null),
          )
          .map((project) => ({
            group: { displayName: project.title, pinned },
            targetProject: project,
            isPreferred: project.id === shell?.projectId,
          })),
      )
      .toSorted((left, right) => Number(right.isPreferred) - Number(left.isPreferred)),
    matchGroupMembers: false,
    isScratch,
    currentProjectKey: shell ? `${thread.environmentId}:${shell.projectId}` : null,
    projectGroupByTargetKey,
    locationByEnvironmentId: projectEnvironmentLocationById,
    pin: (project) => {
      const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
      return group && canPinProjectGroup(group)
        ? {
            name: group.displayName,
            pinned: group.pinned,
            toggle: () => toggleProjectGroupPin(group),
          }
        : null;
    },
    runProject: (project) => moveTo(project.id),
    noProject:
      current && isScratch(current) ? null : { title: gt`No project`, run: () => moveTo(null) },
  });
  const items = useOrderWhileOpen(projectItems, (item) => item.value, true);
  const shownGroups = filterCommandPaletteGroups(
    {
      activeGroups: items.length > 0 ? [{ value: "projects", label: gt`Projects`, items }] : [],
      query,
      isInSubmenu: true,
      projectSearchItems: [],
      threadSearchItems: [],
    },
    m,
  );
  const shown = shownGroups.flatMap((group) => group.items);
  // Kept rows never re-trigger the primitive's auto-highlight event, so default to the first row.
  const active = shown.find((item) => item.value === highlighted) ?? shown[0];
  const label = gt`Move to project…`;

  return (
    <CommandDialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === "escape-key") {
          const event = details.event;
          if (event.repeat || event.isComposing || event.keyCode === 229) {
            details.cancel();
            return;
          }
          if (query) {
            details.cancel();
            setHighlighted(null);
            setQuery("");
            return;
          }
        }
        props.onClose();
      }}
    >
      <CommandDialogPopup
        aria-label={label}
        className="overflow-hidden"
        onBackdropPointerDown={props.onClose}
      >
        <CommandPaletteContent
          aria-label={label}
          autoHighlight="always"
          escapeLabel={query ? gt`Clear search` : undefined}
          footerActionLabel={gt`Move`}
          footerTrailing={
            <span className="text-muted-foreground text-xs">
              <T>Files don't move</T>
            </span>
          }
          inputProps={{
            dir: "ltr",
            placeholder: label,
            startAddon: <FolderIcon />,
            onKeyDown: (event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                // Confirming an IME candidate must not move the thread.
                (
                  event as typeof event & { preventBaseUIHandler?: () => void }
                ).preventBaseUIHandler?.();
                return;
              }
              if (active?.kind !== "action" || !active.pin) return;
              if (!isProjectPinShortcut(event, keybindings)) return;
              event.preventDefault();
              event.stopPropagation();
              active.pin.toggle();
            },
          }}
          items={shown.map((item) => item.value)}
          mode="none"
          onItemHighlighted={(value) => setHighlighted(typeof value === "string" ? value : null)}
          onValueChange={(value) => {
            setHighlighted(null);
            setQuery(value);
          }}
          panelSize="tall-list"
          value={query}
        >
          <CommandPaletteResults
            groups={shownGroups}
            highlightedItemValue={active?.value ?? null}
            isActionsOnly={false}
            keybindings={keybindings}
            onExecuteItem={(item) => {
              if (item.kind !== "action") return;
              props.onClose();
              void item.run();
            }}
            emptyStateMessage={gt`No matching projects.`}
          />
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
