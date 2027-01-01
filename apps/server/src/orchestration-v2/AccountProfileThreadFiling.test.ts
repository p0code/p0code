import { describe, expect, it } from "@effect/vitest";
import {
  AccountProfileId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { newAccountProfile } from "@t3tools/shared/accountProfiles";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountProfileThreadFiling from "./AccountProfileThreadFiling.ts";
import * as Orchestrator from "./Orchestrator.ts";

const personal = AccountProfileId.make("personal");
const school = AccountProfileId.make("school");
const scratchProject = ProjectId.make("scratch-project");
const twoProfiles = {
  ...DEFAULT_SERVER_SETTINGS,
  accountProfiles: [
    newAccountProfile(personal, "Personal", []),
    newAccountProfile(school, "School", []),
  ],
  activeAccountProfileId: personal,
};

describe("AccountProfileThreadFiling", () => {
  it.effect("forgets a deleted thread's team choice", () =>
    Effect.gen(function* () {
      const gone = ThreadId.make("gone");
      const patches: Array<unknown> = [];
      const saved = yield* Deferred.make<void>();
      const deleted = {
        id: EventId.make("deleted"),
        type: "thread.deleted",
        threadId: gone,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {},
      } as unknown as OrchestrationV2DomainEvent;
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.make(deleted) }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            threadTeams: { [gone]: null, kept: null },
          }),
          updateSettings: (patch) =>
            Effect.sync(() => {
              patches.push(patch);
              Deferred.doneUnsafe(saved, Effect.void);
              return DEFAULT_SERVER_SETTINGS;
            }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          isScratchProject: () => Effect.succeed(false),
        }),
      );
      yield* Effect.gen(function* () {
        yield* Layer.build(AccountProfileThreadFiling.layer);
        yield* Deferred.await(saved);
      }).pipe(Effect.provide(dependencies));
      expect(patches).toEqual([{ threadTeams: { [gone]: "default" } }]);
    }),
  );

  it.effect("files a new No project thread even when its project has a stale profile entry", () =>
    Effect.gen(function* () {
      const thread = ThreadId.make("scratch-thread");
      const patches: Array<unknown> = [];
      const saved = yield* Deferred.make<void>();
      const provider = ProviderInstanceId.make("codex");
      const created = {
        id: EventId.make("created"),
        type: "thread.created",
        accountProfileId: school,
        threadId: thread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: thread,
          projectId: scratchProject,
          title: "No project thread",
          providerInstanceId: provider,
          modelSelection: { instanceId: provider, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: thread, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: DateTime.makeUnsafe(0),
          updatedAt: DateTime.makeUnsafe(0),
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      } as unknown as OrchestrationV2DomainEvent;
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.make(created) }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...twoProfiles,
            // A stale project-level entry must not move the whole No project.
            projectAccountProfileIds: { [scratchProject]: personal },
            threadAccountProfileIds: {},
          }),
          updateSettings: (patch) =>
            Effect.sync(() => {
              patches.push(patch);
              Deferred.doneUnsafe(saved, Effect.void);
              return DEFAULT_SERVER_SETTINGS;
            }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          isScratchProject: (projectId) => Effect.succeed(projectId === scratchProject),
        }),
      );
      yield* Effect.gen(function* () {
        yield* Layer.build(AccountProfileThreadFiling.layer);
        yield* Deferred.await(saved);
      }).pipe(Effect.provide(dependencies));
      expect(patches).toEqual([{ threadAccountProfileIds: { [thread]: school } }]);
    }),
  );
});
