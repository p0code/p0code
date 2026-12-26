import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { mergeDeploymentAdvisories } from "@t3tools/client-runtime/deployment-advisories";
import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type {
  DeploymentAdvisoriesInput,
  DeploymentAdvisoriesResult,
  EnvironmentId,
  IssueState,
  ThreadIssueLink,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      link !== undefined && configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  return useEnvironmentQuery(
    link && issuesSupported
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      Boolean(links?.length) &&
      configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  const aggregate =
    links?.length && issuesSupported
      ? Atom.make((get): IssueState | null => {
          const states = links.map(
            (link) =>
              selectEnvironmentQueryData(
                get(
                  issueEnvironment.detail(
                    { environmentId, input: linkedIssueRef(link) },
                    "sidebar",
                  ),
                ),
              )?.state,
          );
          const open = states.find((state) => state?.category === "open");
          if (open !== undefined) return open;
          if (states.includes(undefined)) return null;
          return (
            states.find((state) => state?.closeReason && state.closeReason !== "completed") ??
            states[0] ??
            null
          );
        })
      : emptySidebarIssueState;
  return useAtomValue(aggregate);
}

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = mergedIssueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => mergedIssueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => mergedIssueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

export interface DeploymentAdvisoryTarget {
  readonly environmentId: EnvironmentId;
  readonly input: DeploymentAdvisoriesInput;
}

const deploymentAdvisories = Atom.family((key: string) =>
  Atom.make((get) => {
    const { targets, host } = JSON.parse(key) as {
      readonly targets: ReadonlyArray<DeploymentAdvisoryTarget>;
      readonly host?: string;
    };
    const answers: Array<readonly [EnvironmentId, DeploymentAdvisoriesResult]> = [];
    let failed = false;
    for (const target of targets) {
      const result = get(issueEnvironment.deploymentAdvisories(target));
      const value = Option.getOrNull(AsyncResult.value(result));
      if (value !== null) answers.push([target.environmentId, value]);
      else if (result._tag === "Failure" && !result.waiting) failed = true;
    }
    return { ...mergeDeploymentAdvisories(answers, host), failed };
  }).pipe(Atom.withLabel(`issues:deployment-advisories:${key}`)),
);

/** Alerts already reported for deployed projects, one per advisory across every target. */
export function useDeploymentAdvisories(
  targets: ReadonlyArray<DeploymentAdvisoryTarget>,
  host: string | undefined,
) {
  return useAtomValue(deploymentAdvisories(JSON.stringify({ targets, host })));
}

export function refreshDeploymentAdvisories(targets: ReadonlyArray<DeploymentAdvisoryTarget>) {
  for (const target of targets)
    appAtomRegistry.refresh(issueEnvironment.deploymentAdvisories(target));
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issueEnvironment.candidates,
  formatEnvironmentQueryError,
);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(mergedIssueCandidates.atom(targets));
}
