import type {
  EnvironmentId,
  ScreenShareDelivery,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  ScreenShareSendInput,
  ScreenShareSubscribeInput,
} from "@t3tools/contracts";
import { EnvironmentId as EnvironmentIdSchema } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createScreenShareRelayHandler,
  SCREEN_SHARE_ENVIRONMENT_CLOSED,
  SCREEN_SHARE_ENVIRONMENT_NOT_CONNECTED,
  SCREEN_SHARE_HOST_ENVIRONMENT_UNAVAILABLE,
  SCREEN_SHARE_OWN_SCREEN,
  type ScreenShareSubscriptionOutcome,
} from "./relayHandler";

const primaryEnvironment = EnvironmentIdSchema.make("environment-primary");
const secondaryEnvironment = EnvironmentIdSchema.make("environment-secondary");
const otherEnvironment = EnvironmentIdSchema.make("environment-other");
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

function setup(
  input: {
    readonly connectedEnvironmentIds?: ReadonlyArray<EnvironmentId>;
    readonly hostEnvironmentId?: EnvironmentId | null;
  } = {},
) {
  const events: ScreenShareRelayEvent[] = [];
  let connected: ReadonlyArray<EnvironmentId> = input.connectedEnvironmentIds ?? [
    primaryEnvironment,
    secondaryEnvironment,
  ];
  let hostEnvironment =
    input.hostEnvironmentId === undefined ? primaryEnvironment : input.hostEnvironmentId;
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
    hostEnvironmentId: () => hostEnvironment,
    connectedEnvironmentIds: () => connected,
    isOwnMachine: (environmentId) => environmentId === primaryEnvironment,
    emit: (event) => events.push(event),
    startSubscription,
    send,
  });
  return {
    handler,
    events,
    startSubscription,
    send,
    setConnectedEnvironmentIds: (environmentIds: ReadonlyArray<EnvironmentId>) => {
      connected = environmentIds;
      handler.setConnectedEnvironmentIds(environmentIds);
    },
    setHostEnvironmentId: (environmentId: EnvironmentId | null) => {
      hostEnvironment = environmentId;
    },
    finishSubscription: (outcome: ScreenShareSubscriptionOutcome) => finishSubscription(outcome),
    finishSend: () => finishSend(),
    failSend: (error: Error) => failSend(error),
  };
}

describe("screen-share relay handler", () => {
  it("subscribes on the encoded secondary environment and pins every send to it", async () => {
    const { handler, events, startSubscription, send, finishSubscription, finishSend } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    } satisfies ScreenShareRelayCommand);
    expect(startSubscription).toHaveBeenCalledWith(
      secondaryEnvironment,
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

    handler.handle({
      type: "send",
      requestId: "req-1",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(send).toHaveBeenCalledWith(secondaryEnvironment, sendInput);
    finishSend();
    await vi.waitFor(() =>
      expect(events[1]).toEqual({ type: "send-result", requestId: "req-1", ok: true }),
    );

    finishSubscription({ ok: false, message: "Screen sharing is off." });
    await vi.waitFor(() =>
      expect(events[2]).toEqual({
        type: "closed",
        subscriptionId: "sub-1",
        message: "Screen sharing is off.",
      }),
    );
  });

  it("refuses an environment that is not already connected without dialing it", () => {
    const { handler, events, startSubscription } = setup({
      connectedEnvironmentIds: [primaryEnvironment],
    });
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    expect(startSubscription).not.toHaveBeenCalled();
    expect(events).toEqual([
      {
        type: "closed",
        subscriptionId: "sub-1",
        message: SCREEN_SHARE_ENVIRONMENT_NOT_CONNECTED,
      },
    ]);
  });

  it("refuses to view this computer's own screen but still hosts it", () => {
    const { handler, events, startSubscription } = setup();
    const subscribe = (subscriptionId: string, role: "host" | "viewer") =>
      handler.handle({
        type: "subscribe",
        subscriptionId,
        environmentId: primaryEnvironment,
        input: { ...subscribeInput, role },
      });
    subscribe("sub-1", "viewer");
    expect(startSubscription).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: "closed", subscriptionId: "sub-1", message: SCREEN_SHARE_OWN_SCREEN },
    ]);
    subscribe("sub-2", "host");
    expect(startSubscription).toHaveBeenCalledOnce();
  });

  it("reports the host environment and follows primary changes only for new host codes", () => {
    const { handler, events, startSubscription, setHostEnvironmentId } = setup();
    handler.handle({ type: "host-environment", requestId: "host-1" });
    expect(events[0]).toEqual({
      type: "host-environment-result",
      requestId: "host-1",
      environmentId: primaryEnvironment,
    });

    setHostEnvironmentId(secondaryEnvironment);
    handler.handle({ type: "host-environment", requestId: "host-2" });
    expect(events[1]).toEqual({
      type: "host-environment-result",
      requestId: "host-2",
      environmentId: secondaryEnvironment,
    });

    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    setHostEnvironmentId(primaryEnvironment);
    handler.handle({
      type: "send",
      requestId: "req-1",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(startSubscription).toHaveBeenCalledTimes(1);
    expect(startSubscription.mock.calls[0]?.[0]).toBe(secondaryEnvironment);
    expect(startSubscription.mock.calls[0]?.[3].aborted).toBe(false);

    setHostEnvironmentId(null);
    handler.handle({ type: "host-environment", requestId: "host-3" });
    expect(events.at(-1)).toEqual({
      type: "host-environment-result",
      requestId: "host-3",
      environmentId: null,
      message: SCREEN_SHARE_HOST_ENVIRONMENT_UNAVAILABLE,
    });
  });

  it("fails closed and tears down when the pinned environment disconnects", async () => {
    const {
      handler,
      events,
      startSubscription,
      send,
      setConnectedEnvironmentIds,
      finishSend,
      finishSubscription,
    } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    const signal = startSubscription.mock.calls[0]?.[3];
    handler.handle({
      type: "send",
      requestId: "req-1",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(send).toHaveBeenCalledTimes(1);

    setConnectedEnvironmentIds([primaryEnvironment]);
    expect(signal?.aborted).toBe(true);
    expect(events).toEqual([
      {
        type: "closed",
        subscriptionId: "sub-1",
        message: SCREEN_SHARE_ENVIRONMENT_CLOSED,
      },
      {
        type: "send-result",
        requestId: "req-1",
        ok: false,
        message: SCREEN_SHARE_ENVIRONMENT_CLOSED,
      },
    ]);

    handler.handle({
      type: "send",
      requestId: "req-2",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(events[2]).toEqual({
      type: "send-result",
      requestId: "req-2",
      ok: false,
      message: "No signed-in pairing is active.",
    });

    finishSend();
    finishSubscription({ ok: true });
    await Promise.resolve();
    expect(events).toHaveLength(3);
  });

  it("rejects send commands that do not match the pinned subscription environment", () => {
    const { handler, events, send } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    handler.handle({
      type: "send",
      requestId: "req-1",
      environmentId: primaryEnvironment,
      input: sendInput,
    });
    expect(send).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({
      type: "send-result",
      requestId: "req-1",
      ok: false,
      message: "No signed-in pairing is active.",
    });
  });

  it("aborts a subscription on unsubscribe and dispose without reporting closed", () => {
    const { handler, events, startSubscription } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    const firstSignal = startSubscription.mock.calls[0]?.[3];
    handler.handle({ type: "unsubscribe", subscriptionId: "sub-1" });
    expect(firstSignal?.aborted).toBe(true);

    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-2",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    const secondSignal = startSubscription.mock.calls[1]?.[3];
    handler.dispose();
    expect(secondSignal?.aborted).toBe(true);
    expect(events).toEqual([]);
  });

  it("reports send failure and refuses commands without an active subscription", async () => {
    const { handler, events, send, failSend, finishSubscription } = setup();
    handler.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      environmentId: secondaryEnvironment,
      input: subscribeInput,
    });
    handler.handle({
      type: "send",
      requestId: "req-1",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(send).toHaveBeenCalledWith(secondaryEnvironment, sendInput);
    failSend(new Error("Too many messages."));
    await vi.waitFor(() =>
      expect(events[0]).toEqual({
        type: "send-result",
        requestId: "req-1",
        ok: false,
        message: "Too many messages.",
      }),
    );

    finishSubscription({ ok: false, message: "Screen sharing is off." });
    await vi.waitFor(() => expect(events[1]?.type).toBe("closed"));
    handler.handle({
      type: "send",
      requestId: "req-2",
      environmentId: secondaryEnvironment,
      input: sendInput,
    });
    expect(events[2]).toEqual({
      type: "send-result",
      requestId: "req-2",
      ok: false,
      message: "No signed-in pairing is active.",
    });
  });

  it("does not resolve a disconnected or unknown host environment", () => {
    const { handler, events } = setup({
      connectedEnvironmentIds: [otherEnvironment],
      hostEnvironmentId: primaryEnvironment,
    });
    handler.handle({ type: "host-environment", requestId: "host-1" });
    expect(events).toEqual([
      {
        type: "host-environment-result",
        requestId: "host-1",
        environmentId: null,
        message: SCREEN_SHARE_HOST_ENVIRONMENT_UNAVAILABLE,
      },
    ]);
  });
});
