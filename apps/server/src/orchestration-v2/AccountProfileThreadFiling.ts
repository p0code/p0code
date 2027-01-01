import { isListedThreadLineage, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { newThreadAccountProfilePatch, withAccountProfile } from "@t3tools/shared/accountProfiles";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { forgetThreadKeys } from "../secrets/ThreadKeys.ts";
import * as Option from "effect/Option";
import { forkParked } from "../serverActivation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";

/**
 * Files each new listed thread under the active account profile, so "No project" threads separate
 * like projects do, and forgets deleted threads (their profile and team entries). Threads under a
 * filed project need no entry; a scratch project is never filed as a whole, so its threads always
 * get one.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const keyStore = yield* Effect.serviceOption(ServerSecretStore);
    const file = Effect.fn("AccountProfileThreadFiling.file")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      if (event.type === "thread.created") {
        if (!isListedThreadLineage(event.payload.lineage)) return;
        const current = yield* settings.getSettings;
        // Only a project-level entry can suppress this filing, and a scratch project's is inert.
        const isScratchProject = Object.hasOwn(
          current.projectAccountProfileIds,
          event.payload.projectId,
        )
          ? yield* folders.isScratchProject(event.payload.projectId)
          : undefined;
        const patch = newThreadAccountProfilePatch(
          withAccountProfile(current, event.accountProfileId),
          {
            ...event.payload,
            isScratchProject,
          },
        );
        if (patch !== undefined) yield* settings.updateSettings(patch);
      } else if (event.type === "thread.deleted") {
        if (Option.isSome(keyStore))
          yield* forgetThreadKeys(keyStore.value, event.threadId).pipe(
            Effect.catch(() => Effect.logWarning("Could not remove deleted thread credentials.")),
          );
        const current = yield* settings.getSettings;
        if (Object.hasOwn(current.threadAccountProfileIds, event.threadId)) {
          yield* settings.updateSettings({ threadAccountProfileIds: { [event.threadId]: null } });
        }
        if (Object.hasOwn(current.botThreads ?? {}, event.threadId))
          yield* settings.updateSettings({ botThreads: { [event.threadId]: null } });
        // Saving "default" removes the thread's team entry.
        if (Object.hasOwn(current.threadTeams ?? {}, event.threadId)) {
          yield* settings.updateSettings({ threadTeams: { [event.threadId]: "default" } });
        }
      }
    });
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        file(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to file a thread under its account profile.", cause),
          ),
        ),
      ),
    );
  }),
);
