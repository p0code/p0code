import { resolvePullRequestSearchTarget } from "@t3tools/client-runtime/change-request-links";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { Keyboard } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  profileProjectsAtom,
  profileHiddenEnvironmentIdsAtom,
} from "../../state/account-profile-projects";
import { workspaceConnections } from "../../state/workspace";
import { withoutScratchProjectScope } from "./pullRequestList";
import { usePullRequestListControls } from "./usePullRequestListControls";
import { environmentServerConfigsAtom } from "../../state/server";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

/** A pull request URL submitted in the list search opens it, as a tap on that link would. */
export function useOpenPullRequestReference() {
  const list = usePullRequestListControls();
  const selectDetail = useSelectWorkspaceDetail();
  return (query: string) => {
    const reference = parsePullRequestReference(query);
    if (reference === null) return false;
    const projects = appAtomRegistry.get(profileProjectsAtom);
    const hidden = appAtomRegistry.get(profileHiddenEnvironmentIdsAtom);
    const environments = appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .filter((env) => !hidden.has(env.environmentId));
    const selected =
      environments.find((env) => env.environmentId === list.environmentId)?.environmentId ?? null;
    const controls = withoutScratchProjectScope(list.controlsFor(selected), projects);
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const target = resolvePullRequestSearchTarget({
      url: reference,
      projects,
      projectId: controls.projectId,
      includesEnvironment: (id) =>
        serverConfigs.has(id) &&
        environments.some((env) => env.environmentId === id) &&
        (selected === null || id === selected) &&
        (!controls.projectEnvironmentId || id === controls.projectEnvironmentId),
    });
    if (target === null) return false;
    Keyboard.dismiss();
    selectDetail({
      name: "PullRequest",
      params: {
        environmentId: String(target.project.environmentId),
        projectId: String(target.project.id),
        repository: target.repository,
        number: target.number,
        ...(target.host === undefined ? {} : { host: target.host }),
        ...(parsePullRequestAnchor(reference) === null
          ? {}
          : { navigationUrl: reference, navigationId: Date.now() }),
      },
    });
    return true;
  };
}
