import {
  AcpRegistryOperationError,
  type AcpRegistryListSessionsResult,
  type AcpRegistrySession,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { createAcpSessionList, needsAcpSessionImport } from "./acpSessionList";

const session = (sessionId: string): AcpRegistrySession => ({
  sessionId,
  cwd: "/repo",
  additionalDirectories: [],
  title: sessionId,
  updatedAt: null,
  importedThreadId: null,
});
const page = (...ids: string[]) =>
  AsyncResult.success<AcpRegistryListSessionsResult, unknown>({
    sessions: ids.map(session),
    nextCursor: null,
    canLoad: true,
    canResume: true,
    canDelete: true,
  });
const createList = () =>
  createAcpSessionList({
    environmentId: EnvironmentId.make("environment"),
    instanceId: ProviderInstanceId.make("agent"),
    projectId: ProjectId.make("project"),
  });

describe("createAcpSessionList", () => {
  it("keeps deletions and imports that finish while an older listing loads", async () => {
    const list = createList();
    await list.load(async () => page("deleted", "imported"));
    const pending = Promise.withResolvers<ReturnType<typeof page>>();
    const loading = list.load(() => pending.promise);
    const [deleted, imported] = list.getState().sessions;
    const threadId = ThreadId.make("thread");
    await list.deleteSession(deleted!, async () => AsyncResult.success({}));
    await list.importSession(imported!, async () =>
      AsyncResult.success({ threadId, imported: true }),
    );
    pending.resolve(page("deleted", "imported"));
    await loading;
    expect(list.getState().sessions).toEqual([
      { ...session("imported"), importedThreadId: threadId, nativeHistoryPending: false },
    ]);
  });

  it("lets an import whose history copy failed run again", async () => {
    const list = createList();
    await list.load(async () => page("one"));
    const threadId = ThreadId.make("thread");
    await list.importSession(list.getState().sessions[0]!, async () =>
      AsyncResult.failure(
        Cause.fail(
          new AcpRegistryOperationError({ reason: "probe_failed", message: "No", threadId }),
        ),
      ),
    );
    const [saved] = list.getState().sessions;
    expect(saved?.importedThreadId).toBe(threadId);
    expect(needsAcpSessionImport(saved!)).toBe(true);
  });
});
