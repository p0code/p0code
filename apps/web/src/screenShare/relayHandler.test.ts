import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  ScreenShareSendInput,
  ScreenShareSubscribeInput,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createScreenShareRelayHandler, type ScreenShareSubscriptionOutcome } from "./relayHandler";

const environmentId = "environment-1" as EnvironmentId;
const sessionId = "abcdefghijklmnopqrstuv";
const subscribeInput: ScreenShareSubscribeInput = {
  sessionId,
  role: "host",
} as ScreenShareSubscribeInput;
const sendInput: ScreenShareSendInput = {
  sessionId,
  to: "viewer",
  signal: { type: "end", reason: "host-declined" },
} as ScreenShareSendInput;

function setup(input: { readonly environmentId?: EnvironmentId | null } = {}) {
  const events: ScreenShareRelayEvent[] = [];
  let finishSubscription: (outcome: ScreenShareSubscriptionOutcome) => void = () => undefined;
  let finishSend: () => void = () => undefined;
  let failSend: (error: Error) => void = () => undefined;
  const startSubscription = vi.fn(
    (
      _environmentId: EnvironmentId,
      _input: ScreenShareSubscribeInput,
      _onDelivery: (delivery: ScreenShareDelivery) => void,
      _signal: AbortSignal,
    ) =>
      new Promise<ScreenShareSubscriptionOutcome>((resolve) => {
        finishSubscription = resolve;
      }),
  );
  const send = vi.fn(
    (_environmentId: EnvironmentId, _input: ScreenShareSendInput) =>
      new Promise<void>((resolve, reject) => {
        finishSend = resolve;
        failSend = reject;
      }),
  );
  const handler = createScreenShareRelayHandler({
    environmentId: () => (input.environmentId === undefined ? environmentId : input.environmentId),
    emit: (event) => events.push(event),
    startSubscription,
    send,
  });
  return {
    handler,
    events,
    startSubscription,
    send,
    finishSubscription: (outcome: ScreenShareSubscriptionOutcome) => finishSubscription(outcome),
    finishSend: () => finishSend(),
    failSend: (error: Error) => failSend(error),
  };
}

describe("screen-share relay handler", () => {
  it("subscribes with the env connection, streams deliveries and reports a refusal", async () => {
    const { handler, events, startSubscription, finishSubscription } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      input: subscribeInput,
    } satisfies ScreenShareRelayCommand);
    expect(startSubscription).toHaveBeenCalledWith(
      environmentId,
      subscribeInput,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    const onDelivery = startSubscription.mock.calls[0]?.[2];
    onDelivery?.({ fromSession: "client-2", signal: { type: "join", viewerName: "Sam" } });
    expect(events[0]).toEqual({
      type: "delivery",
      subscriptionId: "sub-1",
      delivery: { fromSession: "client-2", signal: { type: "join", viewerName: "Sam" } },
    });

    finishSubscription({ ok: false, message: "Screen sharing is off." });
    await vi.waitFor(() =>
      expect(events[1]).toEqual({
        type: "closed",
        subscriptionId: "sub-1",
        message: "Screen sharing is off.",
      }),
    );
  });

  it("aborts a subscription on unsubscribe and dispose without reporting closed", async () => {
    const { handler, events, startSubscription } = setup();
    handler.handle({ type: "subscribe", subscriptionId: "sub-1", input: subscribeInput });
    const firstSignal = startSubscription.mock.calls[0]?.[3];
    handler.handle({ type: "unsubscribe", subscriptionId: "sub-1" });
    expect(firstSignal?.aborted).toBe(true);

    handler.handle({ type: "subscribe", subscriptionId: "sub-2", input: subscribeInput });
    const secondSignal = startSubscription.mock.calls[1]?.[3];
    handler.dispose();
    expect(secondSignal?.aborted).toBe(true);
    expect(events).toEqual([]);
  });

  it("reports send success and failure, and refuses when no environment is connected", async () => {
    const { handler, events, send, finishSend, failSend } = setup();
    handler.handle({ type: "send", requestId: "req-1", input: sendInput });
    expect(send).toHaveBeenCalledWith(environmentId, sendInput);
    finishSend();
    await vi.waitFor(() =>
      expect(events[0]).toEqual({ type: "send-result", requestId: "req-1", ok: true }),
    );

    handler.handle({ type: "send", requestId: "req-2", input: sendInput });
    failSend(new Error("Too many messages."));
    await vi.waitFor(() =>
      expect(events[1]).toEqual({
        type: "send-result",
        requestId: "req-2",
        ok: false,
        message: "Too many messages.",
      }),
    );

    const disconnected = setup({ environmentId: null });
    disconnected.handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      input: subscribeInput,
    });
    disconnected.handler.handle({ type: "send", requestId: "req-3", input: sendInput });
    expect(disconnected.events).toEqual([
      { type: "closed", subscriptionId: "sub-1", message: null },
      { type: "send-result", requestId: "req-3", ok: false },
    ]);
    expect(disconnected.startSubscription).not.toHaveBeenCalled();
    expect(disconnected.send).not.toHaveBeenCalled();
  });
});
