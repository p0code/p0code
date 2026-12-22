import {
  type ScreenShareDelivery,
  type ScreenShareSubscribeInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { runStream } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../connection/runtime";

/**
 * Screen-share pairing signals over the environment's authenticated connection. The subscription
 * runs until its caller aborts it or the relay ends it, handing each delivery to `onDelivery`.
 */
export const screenShareSubscribe = createEnvironmentCommand(connectionAtomRuntime, {
  label: "environment-data:screen-share:subscribe",
  execute: (
    input: ScreenShareSubscribeInput & {
      readonly onDelivery: (delivery: ScreenShareDelivery) => void;
    },
  ) =>
    runStream(WS_METHODS.screenShareSubscribe, {
      sessionId: input.sessionId,
      role: input.role,
    }).pipe(Stream.runForEach((delivery) => Effect.sync(() => input.onDelivery(delivery)))),
});

export const screenShareSend = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:screen-share:send",
  tag: WS_METHODS.screenShareSend,
});
