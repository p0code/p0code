import {
  type EnvironmentId,
  type ScreenShareDelivery,
  ScreenSharePanelSubscribeInput,
  type ScreenSharePanelSubscribeInput as ScreenSharePanelSubscribeInputType,
  ScreenShareRelayCommand,
  ScreenShareRelayEvent,
  type ScreenShareRole,
  type ScreenShareSendInput,
  ScreenShareSendInput as ScreenShareSendInputSchema,
  type ScreenShareSessionId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { createScreenShareSessionId, encodeScreenShareCode } from "./ScreenShareCode.ts";

/** Where one share panel receives relayed signals while its pairing is active. */
export interface ScreenSharePanelRelaySink {
  readonly deliver: (delivery: ScreenShareDelivery) => void;
  readonly close: (message: string | null) => void;
}

export type ScreenSharePanelSubscribeResult =
  | { readonly ok: true; readonly subscriptionId: string }
  | { readonly ok: false; readonly message: string };

export type ScreenShareHostCodeResult =
  | {
      readonly ok: true;
      readonly code: string;
      readonly sessionId: ScreenShareSessionId;
      readonly environmentId: EnvironmentId;
    }
  | { readonly ok: false; readonly message: string };

const RENDERER_UNAVAILABLE =
  "Sign in to p0code on this computer to pair through the shared environment.";
const RENDERER_CLOSED = "The connection to p0code closed. Signed-in pairing ended.";
const SEND_UNAVAILABLE = "Could not reach the signed-in environment. Try again.";
const NO_ACTIVE_PAIRING = "No signed-in pairing is active.";

const decodeSubscribe = Schema.decodeUnknownOption(ScreenSharePanelSubscribeInput);
const decodeSend = Schema.decodeUnknownOption(ScreenShareSendInputSchema);
const decodeEvent = Schema.decodeUnknownOption(ScreenShareRelayEvent);

type PendingSend = {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
};

type Subscription = {
  readonly sink: ScreenSharePanelRelaySink;
  readonly environmentId: EnvironmentId;
  readonly sessionId: ScreenShareSessionId;
  readonly role: ScreenShareRole;
};

/**
 * Carries pairing signals between the desktop share panel and the authenticated app renderer.
 * The main renderer uses its existing signed-in connection; this class handles no credentials,
 * grants nothing, and closes every live panel session when that renderer connection goes away.
 */
export class ScreenSharePairing {
  #renderer: ((command: ScreenShareRelayCommand) => void) | null = null;
  #subscriptions = new Map<string, Subscription>();
  #pendingSends = new Map<string, PendingSend>();
  #pendingHostCodes = new Map<string, (result: ScreenShareHostCodeResult) => void>();
  #sequence = 0;

  get rendererAttached(): boolean {
    return this.#renderer !== null;
  }

  attachRenderer(send: (command: ScreenShareRelayCommand) => void): () => void {
    if (this.#renderer !== null) this.clearRenderer();
    this.#renderer = send;
    return () => {
      if (this.#renderer === send) this.clearRenderer();
    };
  }

  clearRenderer(): void {
    this.#renderer = null;
    const subscriptions = [...this.#subscriptions.values()];
    this.#subscriptions.clear();
    for (const subscription of subscriptions) subscription.sink.close(RENDERER_CLOSED);
    const sends = [...this.#pendingSends.values()];
    this.#pendingSends.clear();
    for (const pending of sends) pending.reject(new Error(RENDERER_CLOSED));
    const hostCodes = [...this.#pendingHostCodes.values()];
    this.#pendingHostCodes.clear();
    for (const resolve of hostCodes) resolve({ ok: false, message: RENDERER_CLOSED });
  }

  /** Asks the renderer for a connected host environment to encode into a fresh share code. */
  createHostCode(): Promise<ScreenShareHostCodeResult> {
    const renderer = this.#renderer;
    if (renderer === null) return Promise.resolve({ ok: false, message: RENDERER_UNAVAILABLE });
    const requestId = `share-host-${++this.#sequence}`;
    return new Promise<ScreenShareHostCodeResult>((resolve) => {
      this.#pendingHostCodes.set(requestId, resolve);
      try {
        renderer({ type: "host-environment", requestId });
      } catch {
        this.#pendingHostCodes.delete(requestId);
        resolve({ ok: false, message: SEND_UNAVAILABLE });
      }
    });
  }

  subscribePanel(raw: unknown, sink: ScreenSharePanelRelaySink): ScreenSharePanelSubscribeResult {
    const input = Option.getOrUndefined(decodeSubscribe(raw));
    if (input === undefined) return { ok: false, message: "Invalid signed-in pairing request." };
    const renderer = this.#renderer;
    if (renderer === null) return { ok: false, message: RENDERER_UNAVAILABLE };
    const subscriptionId = `share-sub-${++this.#sequence}`;
    this.#subscriptions.set(subscriptionId, {
      sink,
      environmentId: input.environmentId,
      sessionId: input.sessionId,
      role: input.role,
    });
    try {
      renderer({
        type: "subscribe",
        subscriptionId,
        environmentId: input.environmentId,
        input: { sessionId: input.sessionId, role: input.role },
      });
    } catch {
      this.#subscriptions.delete(subscriptionId);
      return { ok: false, message: SEND_UNAVAILABLE };
    }
    return { ok: true, subscriptionId };
  }

  unsubscribePanel(subscriptionId: string): void {
    if (!this.#subscriptions.delete(subscriptionId)) return;
    try {
      this.#renderer?.({ type: "unsubscribe", subscriptionId });
    } catch {
      // The renderer or its connection already went away; the subscription is gone either way.
    }
  }

  send(raw: unknown): Promise<void> {
    const input = Option.getOrUndefined(decodeSend(raw));
    if (input === undefined) return Promise.reject(new Error("Invalid signed-in pairing signal."));
    const renderer = this.#renderer;
    if (renderer === null) return Promise.reject(new Error(SEND_UNAVAILABLE));
    const subscription = [...this.#subscriptions.values()].find(
      (entry) => entry.sessionId === input.sessionId,
    );
    if (subscription === undefined) return Promise.reject(new Error(NO_ACTIVE_PAIRING));
    const requestId = `share-send-${++this.#sequence}`;
    return new Promise<void>((resolve, reject) => {
      this.#pendingSends.set(requestId, { resolve, reject });
      try {
        renderer({
          type: "send",
          requestId,
          environmentId: subscription.environmentId,
          input,
        });
      } catch {
        this.#pendingSends.delete(requestId);
        reject(new Error(SEND_UNAVAILABLE));
      }
    });
  }

  receive(raw: unknown): void {
    const event = Option.getOrUndefined(decodeEvent(raw));
    if (event === undefined) return;
    switch (event.type) {
      case "delivery": {
        this.#subscriptions.get(event.subscriptionId)?.sink.deliver(event.delivery);
        return;
      }
      case "closed": {
        const subscription = this.#subscriptions.get(event.subscriptionId);
        if (subscription === undefined) return;
        this.#subscriptions.delete(event.subscriptionId);
        subscription.sink.close(event.message);
        return;
      }
      case "send-result": {
        const pending = this.#pendingSends.get(event.requestId);
        if (pending === undefined) return;
        this.#pendingSends.delete(event.requestId);
        if (event.ok) pending.resolve();
        else pending.reject(new Error(event.message ?? SEND_UNAVAILABLE));
        return;
      }
      case "host-environment-result": {
        const resolve = this.#pendingHostCodes.get(event.requestId);
        if (resolve === undefined) return;
        this.#pendingHostCodes.delete(event.requestId);
        if (event.environmentId === null) {
          resolve({ ok: false, message: event.message ?? RENDERER_UNAVAILABLE });
          return;
        }
        try {
          const sessionId = createScreenShareSessionId();
          resolve({
            ok: true,
            sessionId,
            environmentId: event.environmentId,
            code: encodeScreenShareCode({ sessionId, environmentId: event.environmentId }),
          });
        } catch {
          resolve({ ok: false, message: SEND_UNAVAILABLE });
        }
        return;
      }
    }
  }
}

/** One broker for this desktop process; ShareWindow and the main-renderer IPC share it. */
export const screenSharePairing = new ScreenSharePairing();

export type SubscribedScreenShareInput = ScreenSharePanelSubscribeInputType;
export type SentScreenShareInput = ScreenShareSendInput;
