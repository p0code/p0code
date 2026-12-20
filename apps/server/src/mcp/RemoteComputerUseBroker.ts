// @effect-diagnostics nodeBuiltinImport:off -- Request identifiers for the private desktop pipe.
import * as NodeCrypto from "node:crypto";

import {
  OrchestratorMcpFailure,
  type RemoteComputerBinding,
  type RemoteComputerStep,
  type RemoteComputerThread,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Stream from "effect/Stream";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import {
  DesktopBrowserChannel,
  type RemoteComputerDesktopCommand,
  type RemoteComputerDesktopEvent,
} from "../preview/DesktopBrowserChannel.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  bindRemoteComputerUse,
  remoteComputerOwnerKey,
  type RemoteComputerTransport,
} from "./remoteComputerUse.ts";

const GRANT_TTL_MS = 10 * 60_000;
const MAX_LISTED_THREADS = 50;

export interface RemoteComputerPolicy {
  readonly mode: "plan" | "default";
  readonly cancelled: AbortSignal;
  readonly enteredPlan: AbortSignal;
}

export type RemoteComputerAvailability =
  | { readonly kind: "none" }
  | { readonly kind: "ended"; readonly message: string }
  | {
      readonly kind: "active";
      readonly run: (
        input: unknown,
        policy: RemoteComputerPolicy,
      ) => Promise<{ ok: boolean; message: string }>;
    };

type PendingStep = {
  readonly binding: RemoteComputerBinding;
  readonly reply: Deferred.Deferred<{ ok: boolean; message: string }>;
};

interface ActiveGrant {
  readonly binding: RemoteComputerBinding;
  readonly threadId: ThreadId;
  readonly providerInstanceId: string;
  readonly expiresAt: number;
  readonly revoked: AbortController;
  handle?: ReturnType<typeof bindRemoteComputerUse>;
  ownerKey?: string;
}

interface BrokerState {
  readonly active: ActiveGrant | undefined;
  readonly endedThreads: ReadonlySet<string>;
}

const sameBinding = (left: RemoteComputerBinding, right: RemoteComputerBinding) =>
  left.peerId === right.peerId &&
  left.sessionId === right.sessionId &&
  left.grantId === right.grantId;

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message.trim() ? error.message : fallback;

const wallClockNow = () => {
  // @effect-diagnostics-next-line globalDate:off -- Viewer grants use the wall-clock deadline shared with the agent binding.
  return Date.now();
};

const truncatedTitle = (title: string) => {
  const text = title.trim();
  return text.length <= 120 ? text : text.slice(0, 120);
};

export interface RemoteComputerUseBrokerService {
  readonly availability: (scope: McpInvocationScope) => Effect.Effect<RemoteComputerAvailability>;
  readonly revokeForThread: (scope: McpInvocationScope) => Effect.Effect<boolean>;
}

export class RemoteComputerUseBroker extends Context.Service<
  RemoteComputerUseBroker,
  RemoteComputerUseBrokerService
>()("p0/mcp/RemoteComputerUseBroker") {}

export const make = Effect.gen(function* () {
  const channel = yield* DesktopBrowserChannel;
  const threads = yield* ThreadManagementService;
  const state = yield* SynchronizedRef.make<BrokerState>({
    active: undefined,
    endedThreads: new Set<string>(),
  });
  const pendingSteps = new Map<string, PendingStep>();
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const sendCommand = (message: RemoteComputerDesktopCommand) =>
    typeof channel.sendRemoteComputerCommand === "function"
      ? channel.sendRemoteComputerCommand(message).pipe(Effect.ignore)
      : Effect.void;

  const endGrant = Effect.fn("RemoteComputerUseBroker.endGrant")(function* (
    reason: string,
    notifyDesktop: boolean,
    deferAbort = false,
  ) {
    const old = yield* SynchronizedRef.modify(
      state,
      (current): readonly [ActiveGrant | undefined, BrokerState] => {
        if (current.active === undefined) return [undefined, current] as const;
        const ended = new Set(current.endedThreads);
        ended.add(current.active.threadId);
        return [current.active, { active: undefined, endedThreads: ended }] as const;
      },
    );
    if (old === undefined) return;
    const finish = Effect.gen(function* () {
      old.revoked.abort();
      old.handle?.stop();
      const pending = [...pendingSteps.entries()];
      for (const [requestId, entry] of pending) {
        if (!sameBinding(entry.binding, old.binding)) continue;
        pendingSteps.delete(requestId);
        yield* sendCommand({ type: "remoteComputerCancel", requestId });
        yield* Deferred.succeed(entry.reply, { ok: false, message: reason }).pipe(Effect.ignore);
      }
      if (notifyDesktop) {
        yield* sendCommand({
          type: "remoteComputerGrantEnded",
          ...old.binding,
          message: reason,
        });
      }
    });
    if (deferAbort) {
      // Let the completed step return the host's refusal before the grant aborts it.
      yield* Effect.yieldNow;
      yield* finish;
    } else {
      yield* finish;
    }
  });

  const grant = Effect.fn("RemoteComputerUseBroker.grant")(function* (input: {
    readonly threadId: string;
    readonly peerId: string;
    readonly sessionId: string;
    readonly grantId: string;
  }) {
    const threadId = ThreadId.make(input.threadId);
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.runtimeMode !== "full-access" ||
      shell.interactionMode !== "default"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Choose a local full-access/default agent thread that is not archived.",
      });
    }
    yield* endGrant("The viewer selected another agent thread.", true);
    const binding: RemoteComputerBinding = {
      peerId: input.peerId,
      sessionId: input.sessionId,
      grantId: input.grantId,
    };
    yield* SynchronizedRef.update(state, (current) => {
      const ended = new Set(current.endedThreads);
      ended.delete(threadId);
      return {
        active: {
          binding,
          threadId,
          providerInstanceId: shell.providerInstanceId,
          expiresAt: wallClockNow() + GRANT_TTL_MS,
          revoked: new AbortController(),
        },
        endedThreads: ended,
      };
    });
    return {
      ok: true,
      message: "This thread may request steps on the shared computer. The host approves each step.",
    };
  });

  const revoke = Effect.fn("RemoteComputerUseBroker.revoke")(function* (
    binding: RemoteComputerBinding,
    reason: string,
    notifyDesktop: boolean,
  ) {
    const current = yield* SynchronizedRef.get(state);
    if (current.active === undefined || !sameBinding(current.active.binding, binding)) return;
    yield* endGrant(reason, notifyDesktop);
  });

  const sendStep: RemoteComputerTransport = (request, signal) => {
    if (signal.aborted) return Promise.reject(new Error("Remote step cancelled."));
    const effect = Effect.gen(function* () {
      const current = yield* SynchronizedRef.get(state);
      if (current.active === undefined || !sameBinding(current.active.binding, request)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The shared computer grant is no longer active.",
        });
      }
      if (typeof channel.sendRemoteComputerCommand !== "function") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The desktop sharing panel is unavailable.",
        });
      }
      const requestId = NodeCrypto.randomUUID();
      const reply = yield* Deferred.make<{ ok: boolean; message: string }>();
      pendingSteps.set(requestId, {
        binding: {
          peerId: request.peerId,
          sessionId: request.sessionId,
          grantId: request.grantId,
        },
        reply,
      });
      const work = Effect.gen(function* () {
        yield* channel.sendRemoteComputerCommand({
          type: "remoteComputerStep",
          requestId,
          peerId: request.peerId,
          sessionId: request.sessionId,
          grantId: request.grantId,
          step: request.step as RemoteComputerStep,
        });
        return yield* Deferred.await(reply);
      });
      const aborted = Effect.callback<{ ok: boolean; message: string }>((resume) => {
        if (signal.aborted) {
          resume(Effect.succeed({ ok: false, message: "Remote step cancelled." }));
          return;
        }
        const onAbort = () =>
          resume(Effect.succeed({ ok: false, message: "Remote step cancelled." }));
        signal.addEventListener("abort", onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener("abort", onAbort));
      });
      return yield* Effect.raceFirst(work, aborted).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const pending = pendingSteps.get(requestId);
            if (pending === undefined) return;
            pendingSteps.delete(requestId);
            if (!(yield* Deferred.isDone(reply))) {
              yield* channel
                .sendRemoteComputerCommand({ type: "remoteComputerCancel", requestId })
                .pipe(Effect.ignore);
              yield* Deferred.succeed(reply, {
                ok: false,
                message: "Remote step cancelled.",
              }).pipe(Effect.ignore);
            }
          }),
        ),
      );
    });
    return runPromise(effect);
  };

  const availability = Effect.fn("RemoteComputerUseBroker.availability")(function* (
    scope: McpInvocationScope,
  ) {
    const thread = scope.thread;
    if (thread === undefined || scope.client !== undefined) return { kind: "none" } as const;
    const ownerKey = (() => {
      try {
        return remoteComputerOwnerKey(scope);
      } catch {
        return undefined;
      }
    })();
    const current = yield* SynchronizedRef.get(state);
    const active = current.active;
    if (active === undefined || active.threadId !== thread.threadId) {
      if (current.endedThreads.has(thread.threadId)) {
        return {
          kind: "ended",
          message:
            "Shared computer access for this thread ended. Select the thread again in the shared computer panel to allow it.",
        } as const;
      }
      return { kind: "none" } as const;
    }
    if (
      ownerKey === undefined ||
      active.providerInstanceId !== thread.providerInstanceId ||
      (active.ownerKey !== undefined && active.ownerKey !== ownerKey)
    ) {
      return {
        kind: "ended",
        message: "This shared computer grant belongs to another agent session.",
      } as const;
    }
    if (wallClockNow() >= active.expiresAt) {
      yield* endGrant("The shared computer grant expired.", true);
      return {
        kind: "ended",
        message: "The shared computer grant expired. Ask the user to allow the thread again.",
      } as const;
    }
    const shell = yield* threads
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.runtimeMode !== "full-access" ||
      shell.providerInstanceId !== active.providerInstanceId
    ) {
      yield* endGrant("The selected thread is no longer a live full-access agent thread.", true);
      return {
        kind: "ended",
        message:
          "Shared computer access needs a live local full-access/default thread. Switch this thread to full access or select it again.",
      } as const;
    }
    let handle = active.handle;
    if (handle === undefined) {
      const bound = yield* SynchronizedRef.modify(state, (latest) => {
        if (latest.active !== active || latest.active.handle !== undefined) {
          return [latest.active?.handle, latest] as const;
        }
        try {
          const nextHandle = bindRemoteComputerUse(
            scope,
            {
              peerId: active.binding.peerId,
              sessionId: active.binding.sessionId,
              grantId: active.binding.grantId,
              viewerOptIn: true,
              hostApprovedAgentControl: true,
              connected: true,
              expiresAt: active.expiresAt,
              revoked: active.revoked.signal,
            },
            sendStep,
          );
          const nextActive = { ...latest.active, handle: nextHandle, ownerKey };
          return [nextHandle, { ...latest, active: nextActive }] as const;
        } catch {
          return [undefined, latest] as const;
        }
      });
      if (bound === undefined) {
        const latest = yield* SynchronizedRef.get(state);
        if (latest.active === undefined || !sameBinding(latest.active.binding, active.binding)) {
          return {
            kind: "ended",
            message: "Shared computer access ended before the step could run.",
          } as const;
        }
        if (latest.active.handle === undefined) {
          yield* endGrant("The shared computer grant ended.", true);
          return {
            kind: "ended",
            message: "The shared computer grant ended. Ask the user to allow the thread again.",
          } as const;
        }
        handle = latest.active.handle;
      } else {
        handle = bound;
      }
      const pinned = yield* SynchronizedRef.get(state);
      if (pinned.active?.ownerKey !== ownerKey || pinned.active.handle === undefined) {
        return {
          kind: "ended",
          message: "This shared computer grant belongs to another agent session.",
        } as const;
      }
      handle = pinned.active.handle;
    }
    const boundHandle = handle;
    const binding: RemoteComputerBinding = active.binding;
    return {
      kind: "active",
      run: (input: unknown, policy: RemoteComputerPolicy) =>
        boundHandle.run(scope, binding, input, policy).then((result) => ({
          ok: result.ok,
          message: result.message,
        })),
    } as const;
  });

  const listThreads = Effect.fn("RemoteComputerUseBroker.listThreads")(function* (
    requestId: string,
  ) {
    const listed = yield* threads
      .listProjectThreads({ includeSubagents: false })
      .pipe(Effect.orElseSucceed(() => []));
    const eligible: Array<RemoteComputerThread> = [];
    for (const entry of listed) {
      if (eligible.length >= MAX_LISTED_THREADS) break;
      const shell = yield* threads.getThreadShell(entry.id).pipe(Effect.orElseSucceed(() => null));
      if (
        shell === null ||
        shell.deletedAt !== null ||
        shell.archivedAt !== null ||
        shell.runtimeMode !== "full-access" ||
        shell.interactionMode !== "default"
      ) {
        continue;
      }
      eligible.push({ threadId: entry.id, title: truncatedTitle(entry.title || entry.id) });
    }
    return {
      type: "remoteComputerThreadsResult" as const,
      requestId,
      ok: true,
      message: eligible.length
        ? "Choose a local full-access thread for agent control."
        : "No local full-access/default agent threads are available.",
      threads: eligible,
    };
  });

  const handleEvent = Effect.fn("RemoteComputerUseBroker.handleEvent")(function* (
    event: RemoteComputerDesktopEvent,
  ) {
    if (event.type === "remoteComputerThreadsRequest") {
      yield* sendCommand(yield* listThreads(event.requestId));
      return;
    }
    if (event.type === "remoteComputerGrant") {
      const result = yield* grant(event).pipe(
        Effect.map((value) => ({ ok: value.ok, message: value.message })),
        Effect.catch((error) =>
          Effect.succeed({ ok: false, message: messageOf(error, "Could not allow that thread.") }),
        ),
      );
      yield* sendCommand({
        type: "remoteComputerGrantResult",
        requestId: event.requestId,
        ...result,
      });
      return;
    }
    if (event.type === "remoteComputerRevoke") {
      yield* revoke(event, "The viewer ended shared computer access.", false);
      return;
    }
    const pending = pendingSteps.get(event.requestId);
    if (pending === undefined) return;
    pendingSteps.delete(event.requestId);
    yield* Deferred.succeed(pending.reply, { ok: event.ok, message: event.message }).pipe(
      Effect.ignore,
    );
    if (!event.ok) {
      const current = yield* SynchronizedRef.get(state);
      if (current.active !== undefined && sameBinding(current.active.binding, pending.binding)) {
        yield* endGrant(event.message.trim() || "The shared computer ended control.", true, true);
      }
    }
  });

  if (channel.remoteComputerEvents !== undefined) {
    yield* Stream.runForEach(channel.remoteComputerEvents, handleEvent).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("remote computer event stream stopped", { cause }),
      ),
      Effect.forkScoped,
    );
  }

  return RemoteComputerUseBroker.of({
    availability,
    revokeForThread: Effect.fn("RemoteComputerUseBroker.revokeForThread")(function* (scope) {
      const current = yield* SynchronizedRef.get(state);
      if (current.active === undefined || current.active.threadId !== scope.thread?.threadId) {
        return false;
      }
      yield* endGrant("The agent stopped using the shared computer.", true);
      return true;
    }),
  });
});

export const layer = Layer.effect(RemoteComputerUseBroker, make);
