import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  ScreenShareSendInput,
  ScreenShareSessionId,
  ScreenShareSubscribeInput,
} from "@t3tools/contracts";

export type ScreenShareSubscriptionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message?: string };

export interface ScreenShareRelayHandlerDependencies {
  /** The connected environment a host share code should encode, or null when none is connected. */
  readonly hostEnvironmentId: () => EnvironmentId | null;
  /** Environments currently connected on this client; nothing else is resolved or dialed. */
  readonly connectedEnvironmentIds: () => ReadonlyArray<EnvironmentId>;
  /** Whether an environment runs on this computer, whose own screen it must not view. */
  readonly isOwnMachine: (environmentId: EnvironmentId) => boolean;
  readonly emit: (event: ScreenShareRelayEvent) => void;
  readonly startSubscription: (
    environmentId: EnvironmentId,
    input: ScreenShareSubscribeInput,
    onDelivery: (delivery: ScreenShareDelivery) => void,
    signal: AbortSignal,
  ) => Promise<ScreenShareSubscriptionOutcome>;
  readonly send: (environmentId: EnvironmentId, input: ScreenShareSendInput) => Promise<void>;
}

export const SCREEN_SHARE_ENVIRONMENT_NOT_CONNECTED =
  "That share is on an environment that is not connected on this computer.";
export const SCREEN_SHARE_ENVIRONMENT_CLOSED =
  "The connection to that environment closed. Signed-in pairing ended.";
export const SCREEN_SHARE_HOST_ENVIRONMENT_UNAVAILABLE =
  "Sign in to p0code on this computer with a connected environment to host.";
export const SCREEN_SHARE_OWN_SCREEN =
  "That code shares the computer you are using. Enter a code from a different computer.";
const NO_ACTIVE_PAIRING = "No signed-in pairing is active.";
const SHARE_ALREADY_ACTIVE = "This share is already active on this computer.";

const failureMessage = (error: unknown): string | undefined =>
  error instanceof Error && error.message ? error.message : undefined;

type ActiveSubscription = {
  readonly abort: AbortController;
  readonly environmentId: EnvironmentId;
  readonly sessionId: ScreenShareSessionId;
};

/**
 * Turns main-process relay commands into one environment subscription or signal. The renderer's
 * existing authenticated connection is the only transport; disposing aborts every subscription.
 * Each subscription and all its sends stay pinned to the environment encoded in its share code.
 */
export function createScreenShareRelayHandler(deps: ScreenShareRelayHandlerDependencies) {
  const subscriptions = new Map<string, ActiveSubscription>();
  const pinnedBySession = new Map<ScreenShareSessionId, ActiveSubscription>();
  const pendingSends = new Map<string, { readonly environmentId: EnvironmentId }>();

  const syncConnectedEnvironmentIds = () => new Set(deps.connectedEnvironmentIds());

  const removeSubscription = (subscriptionId: string, entry: ActiveSubscription) => {
    if (subscriptions.get(subscriptionId) !== entry) return false;
    subscriptions.delete(subscriptionId);
    if (pinnedBySession.get(entry.sessionId) === entry) pinnedBySession.delete(entry.sessionId);
    return true;
  };

  const tearDownEnvironment = (environmentId: EnvironmentId, message: string) => {
    for (const [subscriptionId, entry] of subscriptions) {
      if (entry.environmentId !== environmentId) continue;
      if (!removeSubscription(subscriptionId, entry)) continue;
      entry.abort.abort();
      deps.emit({ type: "closed", subscriptionId, message });
    }
    for (const [requestId, pending] of pendingSends) {
      if (pending.environmentId !== environmentId) continue;
      pendingSends.delete(requestId);
      deps.emit({ type: "send-result", requestId, ok: false, message });
    }
  };

  const setConnectedEnvironmentIds = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    const next = new Set(environmentIds);
    const disconnected = new Set<EnvironmentId>();
    for (const entry of pinnedBySession.values()) {
      if (!next.has(entry.environmentId)) disconnected.add(entry.environmentId);
    }
    for (const pending of pendingSends.values()) {
      if (!next.has(pending.environmentId)) disconnected.add(pending.environmentId);
    }
    for (const environmentId of disconnected) {
      tearDownEnvironment(environmentId, SCREEN_SHARE_ENVIRONMENT_CLOSED);
    }
  };

  const handle = (command: ScreenShareRelayCommand) => {
    switch (command.type) {
      case "host-environment": {
        const connected = syncConnectedEnvironmentIds();
        const selected = deps.hostEnvironmentId();
        const environmentId = selected !== null && connected.has(selected) ? selected : null;
        deps.emit({
          type: "host-environment-result",
          requestId: command.requestId,
          environmentId,
          ...(environmentId === null ? { message: SCREEN_SHARE_HOST_ENVIRONMENT_UNAVAILABLE } : {}),
        });
        return;
      }
      case "subscribe": {
        if (subscriptions.has(command.subscriptionId)) return;
        const connected = syncConnectedEnvironmentIds();
        if (!connected.has(command.environmentId)) {
          deps.emit({
            type: "closed",
            subscriptionId: command.subscriptionId,
            message: SCREEN_SHARE_ENVIRONMENT_NOT_CONNECTED,
          });
          return;
        }
        if (command.input.role === "viewer" && deps.isOwnMachine(command.environmentId)) {
          deps.emit({
            type: "closed",
            subscriptionId: command.subscriptionId,
            message: SCREEN_SHARE_OWN_SCREEN,
          });
          return;
        }
        const sessionId = command.input.sessionId;
        if (pinnedBySession.has(sessionId)) {
          deps.emit({
            type: "closed",
            subscriptionId: command.subscriptionId,
            message: SHARE_ALREADY_ACTIVE,
          });
          return;
        }
        const entry: ActiveSubscription = {
          abort: new AbortController(),
          environmentId: command.environmentId,
          sessionId,
        };
        subscriptions.set(command.subscriptionId, entry);
        pinnedBySession.set(sessionId, entry);
        void deps
          .startSubscription(
            entry.environmentId,
            command.input,
            (delivery) => {
              if (subscriptions.get(command.subscriptionId) !== entry) return;
              deps.emit({
                type: "delivery",
                subscriptionId: command.subscriptionId,
                delivery,
              });
            },
            entry.abort.signal,
          )
          .then(
            (outcome) => {
              if (!removeSubscription(command.subscriptionId, entry)) return;
              if (entry.abort.signal.aborted) return;
              deps.emit({
                type: "closed",
                subscriptionId: command.subscriptionId,
                message: outcome.ok ? null : (outcome.message ?? null),
              });
            },
            (error: unknown) => {
              if (!removeSubscription(command.subscriptionId, entry)) return;
              if (entry.abort.signal.aborted) return;
              deps.emit({
                type: "closed",
                subscriptionId: command.subscriptionId,
                message: failureMessage(error) ?? null,
              });
            },
          );
        return;
      }
      case "send": {
        const connected = syncConnectedEnvironmentIds();
        const pinned = pinnedBySession.get(command.input.sessionId);
        if (pinned === undefined || pinned.environmentId !== command.environmentId) {
          deps.emit({
            type: "send-result",
            requestId: command.requestId,
            ok: false,
            message: NO_ACTIVE_PAIRING,
          });
          return;
        }
        if (!connected.has(pinned.environmentId)) {
          deps.emit({
            type: "send-result",
            requestId: command.requestId,
            ok: false,
            message: SCREEN_SHARE_ENVIRONMENT_CLOSED,
          });
          return;
        }
        const environmentId = pinned.environmentId;
        pendingSends.set(command.requestId, { environmentId });
        void deps.send(environmentId, command.input).then(
          () => {
            if (!pendingSends.delete(command.requestId)) return;
            deps.emit({ type: "send-result", requestId: command.requestId, ok: true });
          },
          (error: unknown) => {
            if (!pendingSends.delete(command.requestId)) return;
            const message = failureMessage(error);
            deps.emit({
              type: "send-result",
              requestId: command.requestId,
              ok: false,
              ...(message === undefined ? {} : { message }),
            });
          },
        );
        return;
      }
      case "unsubscribe": {
        const entry = subscriptions.get(command.subscriptionId);
        if (entry === undefined) return;
        removeSubscription(command.subscriptionId, entry);
        entry.abort.abort();
        return;
      }
    }
  };

  const dispose = () => {
    const active = [...subscriptions.values()];
    subscriptions.clear();
    pinnedBySession.clear();
    for (const entry of active) entry.abort.abort();
    const sends = [...pendingSends.keys()];
    pendingSends.clear();
    for (const requestId of sends) {
      deps.emit({
        type: "send-result",
        requestId,
        ok: false,
        message: SCREEN_SHARE_ENVIRONMENT_CLOSED,
      });
    }
  };

  return { handle, dispose, setConnectedEnvironmentIds };
}
