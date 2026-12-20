import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  ScreenShareSendInput,
  ScreenShareSubscribeInput,
} from "@t3tools/contracts";

export type ScreenShareSubscriptionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message?: string };

export interface ScreenShareRelayHandlerDependencies {
  readonly environmentId: () => EnvironmentId | null;
  readonly emit: (event: ScreenShareRelayEvent) => void;
  readonly startSubscription: (
    environmentId: EnvironmentId,
    input: ScreenShareSubscribeInput,
    onDelivery: (delivery: ScreenShareDelivery) => void,
    signal: AbortSignal,
  ) => Promise<ScreenShareSubscriptionOutcome>;
  readonly send: (environmentId: EnvironmentId, input: ScreenShareSendInput) => Promise<void>;
}

const failureMessage = (error: unknown): string | undefined =>
  error instanceof Error && error.message ? error.message : undefined;

/**
 * Turns main-process relay commands into one environment subscription or signal. The renderer's
 * existing authenticated connection is the only transport; disposing aborts every subscription.
 */
export function createScreenShareRelayHandler(deps: ScreenShareRelayHandlerDependencies) {
  const subscriptions = new Map<string, AbortController>();

  const handle = (command: ScreenShareRelayCommand) => {
    switch (command.type) {
      case "subscribe": {
        if (subscriptions.has(command.subscriptionId)) return;
        const environmentId = deps.environmentId();
        if (environmentId === null) {
          deps.emit({
            type: "closed",
            subscriptionId: command.subscriptionId,
            message: null,
          });
          return;
        }
        const abort = new AbortController();
        subscriptions.set(command.subscriptionId, abort);
        void deps
          .startSubscription(
            environmentId,
            command.input,
            (delivery) =>
              deps.emit({
                type: "delivery",
                subscriptionId: command.subscriptionId,
                delivery,
              }),
            abort.signal,
          )
          .then(
            (outcome) => {
              if (subscriptions.get(command.subscriptionId) !== abort) return;
              subscriptions.delete(command.subscriptionId);
              if (abort.signal.aborted) return;
              deps.emit({
                type: "closed",
                subscriptionId: command.subscriptionId,
                message: outcome.ok ? null : (outcome.message ?? null),
              });
            },
            (error: unknown) => {
              if (subscriptions.get(command.subscriptionId) !== abort) return;
              subscriptions.delete(command.subscriptionId);
              if (abort.signal.aborted) return;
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
        const environmentId = deps.environmentId();
        if (environmentId === null) {
          deps.emit({
            type: "send-result",
            requestId: command.requestId,
            ok: false,
          });
          return;
        }
        void deps.send(environmentId, command.input).then(
          () => deps.emit({ type: "send-result", requestId: command.requestId, ok: true }),
          (error: unknown) => {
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
        const abort = subscriptions.get(command.subscriptionId);
        if (abort === undefined) return;
        subscriptions.delete(command.subscriptionId);
        abort.abort();
        return;
      }
    }
  };

  const dispose = () => {
    const active = [...subscriptions.values()];
    subscriptions.clear();
    for (const abort of active) abort.abort();
  };

  return { handle, dispose };
}
