import type { ThreadRunSummary, ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import { previewThreads } from "@t3tools/client-runtime/thread-row-preview-threads";
import {
  type AccountProfile,
  AccountProfileId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProfileFilteringSettings } from "@t3tools/shared/accountProfiles";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyProfileActivity,
  countProfileActivity,
  type ProfileActivityThread,
} from "./profileActivity.logic";

const NOW = "2026-06-02T12:00:00.000Z";
const BEFORE = "2026-06-02T10:00:00.000Z";
const AFTER = "2026-06-02T11:00:00.000Z";
const laptop = EnvironmentId.make("environment:laptop");
const school = EnvironmentId.make("environment:school");
const workProject = ProjectId.make("project-work");
const personalProject = ProjectId.make("project-personal");
const work = AccountProfileId.make("work");
const personal = AccountProfileId.make("personal");

const profile = (id: AccountProfileId, linked: EnvironmentId[] = []): AccountProfile => ({
  id,
  name: id,
  instanceOrder: [],
  excludedInstanceIds: [],
  linkedEnvironmentIds: linked,
  autoSwitchOnLimit: false,
});

const base = previewThreads({
  environmentId: laptop,
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
})[0]!.thread;

const runtime = (status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary => ({
  status,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: BEFORE,
});

const run = (status: ThreadRunSummary["status"]): ThreadRunSummary => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: BEFORE,
  startedAt: BEFORE,
  completedAt: AFTER,
  assistantMessageId: null,
});

let nextId = 0;
function thread(overrides: Partial<ProfileActivityThread> = {}): ProfileActivityThread {
  nextId += 1;
  const id = ThreadId.make(`thread-${nextId}`);
  return {
    ...base,
    id,
    environmentId: laptop,
    projectId: workProject,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestRun: null,
    lastVisitedAt: BEFORE,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    remoteWorking: false,
    pendingBackgroundTasks: [],
    ...overrides,
  };
}

const needsYou = () => thread({ hasPendingApprovals: true });
const working = () => thread({ runtime: runtime("running") });
const failed = () => thread({ runtime: runtime("failed"), latestRun: run("failed") });
const done = () => thread({ runtime: runtime("completed"), latestRun: run("completed") });

const profiles = [profile(work), profile(personal)];
const filing = (linkedPersonal: EnvironmentId[] = []): ProfileFilteringSettings => ({
  accountProfiles: [profile(work), profile(personal, linkedPersonal)],
  activeAccountProfileId: work,
  projectAccountProfileIds: { [personalProject]: personal },
  threadAccountProfileIds: {},
});

function count(
  threads: ProfileActivityThread[],
  settings: ProfileFilteringSettings | null = filing(),
  delegatedUnderParent: ReadonlySet<string> = new Set(),
) {
  return countProfileActivity({
    profileIds: profiles.map((p) => p.id),
    threads,
    visibility: {
      projectScratchByKey: new Map([
        [`${laptop}:${workProject}`, false],
        [`${laptop}:${personalProject}`, false],
        [`${school}:${personalProject}`, false],
      ]),
      // Each machine's own filing, with the primary's profiles; see profileSeparatingSettingsAtom.
      separatingByEnvironment: new Map(
        settings === null
          ? []
          : [
              [laptop, settings],
              [school, settings],
            ],
      ),
      primarySeparating: settings,
    },
    delegatedUnderParent,
    localLastVisitedAtByKey: {},
    now: NOW,
  });
}

describe("classifyProfileActivity", () => {
  it("buckets thread statuses like the sidebar folder dot", () => {
    expect(classifyProfileActivity(needsYou())).toBe("needsYou");
    expect(classifyProfileActivity(thread({ hasPendingUserInput: true }))).toBe("needsYou");
    expect(classifyProfileActivity(thread({ pendingGuestMessageCount: 1 }))).toBe("needsYou");
    expect(classifyProfileActivity(working())).toBe("working");
    expect(classifyProfileActivity(failed())).toBe("failed");
    expect(classifyProfileActivity(done())).toBe("done");
    expect(classifyProfileActivity(thread())).toBeNull();
  });

  it("drops done and failed once the thread was opened after the run", () => {
    expect(classifyProfileActivity({ ...done(), lastVisitedAt: NOW })).toBeNull();
    expect(classifyProfileActivity({ ...failed(), lastVisitedAt: NOW })).toBeNull();
  });
});

describe("countProfileActivity", () => {
  it("counts each thread under the profile its project is filed in", () => {
    const counts = count([
      needsYou(),
      working(),
      done(),
      { ...failed(), projectId: personalProject },
      { ...needsYou(), projectId: personalProject },
    ]);
    expect(counts.get(work)).toEqual({ needsYou: 1, failed: 0, done: 1, working: 1 });
    expect(counts.get(personal)).toEqual({ needsYou: 1, failed: 1, done: 0, working: 0 });
  });

  it("leaves out machines a profile isn't linked to", () => {
    const counts = count(
      [
        { ...needsYou(), projectId: personalProject },
        { ...working(), projectId: personalProject, environmentId: school },
      ],
      filing([school]),
    );
    expect(counts.get(personal)).toEqual({ needsYou: 0, failed: 0, done: 0, working: 1 });
  });

  it("skips archived, settled, snoozed and nested threads", () => {
    const child = needsYou();
    const counts = count([
      { ...needsYou(), archivedAt: BEFORE },
      { ...needsYou(), settledOverride: "settled" },
      { ...done(), snoozedUntil: "2026-06-03T00:00:00.000Z" },
      {
        ...child,
        lineage: {
          rootThreadId: child.id,
          parentThreadId: child.id,
          relationshipToParent: "subagent",
        },
      },
    ]);
    expect(counts.get(work)).toEqual({ needsYou: 0, failed: 0, done: 0, working: 0 });
  });

  it("counts every thread in every profile when profiles don't separate work", () => {
    const counts = count([needsYou(), working()], null);
    expect(counts.get(work)).toEqual(counts.get(personal));
    expect(counts.get(work)).toEqual({ needsYou: 1, failed: 0, done: 0, working: 1 });
  });
});
