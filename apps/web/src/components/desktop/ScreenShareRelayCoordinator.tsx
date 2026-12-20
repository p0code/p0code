import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  ScreenShareSendInput,
  ScreenShareSubscribeInput,
} from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useContext, useEffect, useEffectEvent } from "react";

import { screenShareSend, screenShareSubscribe } from "../../state/screenShare";
import { primaryEnvironmentIdAtom, localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  createScreenShareRelayHandler,
  type ScreenShareSubscriptionOutcome,
} from "../../screenShare/relayHandler";

const failureMessage = (error: unknown): string | undefined =>
  error instanceof Error && error.message ? error.message : undefined;

const subscriptionFailure = (error: unknown): ScreenShareSubscriptionOutcome => {
  const message = failureMessage(error);
  return message === undefined ? { ok: false } : { ok: false, message };
};

/**
 * Carries signed-in screen-share pairing between the desktop share panel and this renderer's
 * existing authenticated environment connection. Mounted once for the desktop app shell.
 */
export function ScreenShareRelayCoordinator() {
  const registry = useContext(RegistryContext);
  const bridge = window.desktopBridge?.screenShareRelay;
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const readEnvironmentId = useEffectEvent(
    (): EnvironmentId | null => primaryEnvironmentId ?? localEnvironmentId,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the main-process relay listener and renderer-ready state in step with this mounted app shell
  useEffect(() => {
    if (bridge === undefined) return;
    const handler = createScreenShareRelayHandler({
      environmentId: () => readEnvironmentId(),
      emit: (event: ScreenShareRelayEvent) => {
        void bridge.emit(event).catch(() => undefined);
      },
      startSubscription: (
        environmentId,
        input: ScreenShareSubscribeInput,
        onDelivery: (delivery: ScreenShareDelivery) => void,
        signal: AbortSignal,
      ) =>
        runAtomCommand(
          registry,
          screenShareSubscribe,
          {
            environmentId,
            input: {
              sessionId: input.sessionId,
              role: input.role,
              onDelivery,
            },
          },
          { reportFailure: false, signal },
        ).then(
          (result) =>
            result._tag === "Success"
              ? { ok: true }
              : subscriptionFailure(squashAtomCommandFailure(result)),
          (error: unknown) => subscriptionFailure(error),
        ),
      send: async (environmentId: EnvironmentId, input: ScreenShareSendInput) => {
        const result = await runAtomCommand(
          registry,
          screenShareSend,
          { environmentId, input },
          { reportFailure: false },
        );
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
    });
    const unsubscribe = bridge.onCommand((command: ScreenShareRelayCommand) => {
      handler.handle(command);
    });
    void bridge.setReady(true).catch(() => undefined);
    return () => {
      handler.dispose();
      unsubscribe();
      void bridge.setReady(false).catch(() => undefined);
    };
  }, [bridge, registry]);

  return null;
}
