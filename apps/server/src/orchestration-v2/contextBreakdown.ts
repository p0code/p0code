import { ContextBreakdownError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type * as ThreadManagementService from "./ThreadManagementService.ts";

/** What fills the context of the agent session a thread is running on right now. */
export const readContextBreakdown = Effect.fn("readContextBreakdown")(function* (
  services: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  },
  threadId: ThreadId,
) {
  const fail = (reason: ContextBreakdownError["reason"], cause?: unknown) =>
    new ContextBreakdownError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });
  const records = yield* services.threadManagement
    .getThreadRecords(threadId, ["providerThreads"])
    .pipe(Effect.mapError((cause) => fail("request-failed", cause)));
  const providerThread = records.providerThreads.find(
    (candidate) => candidate.id === records.thread.activeProviderThreadId,
  );
  if (providerThread?.providerSessionId == null) return yield* fail("session-stopped");
  const runtime = Option.getOrUndefined(
    yield* services.providerSessions
      .get(providerThread.providerSessionId)
      .pipe(Effect.mapError((cause) => fail("request-failed", cause))),
  );
  if (runtime === undefined) return yield* fail("session-stopped");
  if (runtime.contextBreakdown === undefined) return yield* fail("provider-unsupported");
  return yield* runtime
    .contextBreakdown({ providerThread })
    .pipe(
      Effect.mapError((cause) =>
        fail(
          cause._tag === "ProviderAdapterSessionStoppedError"
            ? "session-stopped"
            : "request-failed",
          cause,
        ),
      ),
    );
});
