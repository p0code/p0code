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
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { screenShareSend, screenShareSubscribe } from "../../state/screenShare";
import {
  primaryEnvironmentIdAtom,
  localEnvironmentIdAtom,
  resolveConnectedHostEnvironmentId,
} from "../../state/primaryEnvironment";
import { environmentSummaries } from "../../state/presentation";
import { isOwnMachineAtom } from "../../state/screenRoute";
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
  const connectedEnvironmentIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const handlerRef = useRef<ReturnType<typeof createScreenShareRelayHandler> | null>(null);
  const readHostEnvironmentId = useEffectEvent((): EnvironmentId | null =>
    resolveConnectedHostEnvironmentId({
      primaryEnvironmentId,
      localEnvironmentId,
      connectedEnvironmentIds,
    }),
  );
  const readConnectedEnvironmentIds = useEffectEvent(
    (): ReadonlyArray<EnvironmentId> => connectedEnvironmentIds,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the main-process relay listener and renderer-ready state in step with this mounted app shell
  useEffect(() => {
    if (bridge === undefined) return;
    const handler = createScreenShareRelayHandler({
      hostEnvironmentId: () => readHostEnvironmentId(),
      connectedEnvironmentIds: () => readConnectedEnvironmentIds(),
      isOwnMachine: (environmentId) => registry.get(isOwnMachineAtom(environmentId)),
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
    handler.setConnectedEnvironmentIds(readConnectedEnvironmentIds());
    handlerRef.current = handler;
    const unsubscribe = bridge.onCommand((command: ScreenShareRelayCommand) => {
      handler.handle(command);
    });
    void bridge.setReady(true).catch(() => undefined);
    return () => {
      if (handlerRef.current === handler) handlerRef.current = null;
      handler.dispose();
      unsubscribe();
      void bridge.setReady(false).catch(() => undefined);
    };
  }, [bridge, registry]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tears down main-process relay subscriptions and sends when a pinned environment disconnects
  useEffect(() => {
    handlerRef.current?.setConnectedEnvironmentIds(connectedEnvironmentIds);
  }, [connectedEnvironmentIds]);

  return null;
}
