import { EnvironmentId, type ScreenShareSessionId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { encodeScreenShareCode } from "./computerUse/ScreenShareCode.ts";

const state = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const channel = {
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void | Promise<void>) | null,
    onopen: null as (() => void | Promise<void>) | null,
    readyState: "open",
    send: vi.fn(),
    close: vi.fn(),
  };
  return {
    listeners,
    channel,
    peerSend: channel.send,
    invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
    send: vi.fn((..._args: unknown[]) => {}),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.set(channel, listener);
    }),
  };
});

vi.mock("electron", () => ({
  ipcRenderer: { invoke: state.invoke, send: state.send, on: state.on },
}));

import "./share-preload.ts";

const secondaryEnvironment = EnvironmentId.make("environment-secondary");
const sessionId = "abcdefghijklmnopqrstuv";
const shareCode = encodeScreenShareCode({
  sessionId: sessionId as ScreenShareSessionId,
  environmentId: secondaryEnvironment,
});

let ownSdp = "local-sdp";
let lastConnection:
  | {
      addTransceiver: ReturnType<typeof vi.fn>;
      setRemoteDescription: ReturnType<typeof vi.fn>;
      getSenders: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }
  | undefined;

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function mockHostAndSubscribe() {
  state.invoke.mockImplementation(async (channel) => {
    if (channel === "share-relay-host") {
      return {
        ok: true,
        code: shareCode,
        sessionId,
        environmentId: secondaryEnvironment,
      };
    }
    return { ok: true };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.listeners.clear();
  state.invoke.mockReset();
  state.invoke.mockResolvedValue(undefined);
  state.send.mockClear();
  state.peerSend.mockClear();
  const channel = state.channel;
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      connectionState = "new";
      iceConnectionState = "new";
      iceGatheringState = "complete";
      sctp = { maxMessageSize: 65535 };
      localDescription: { type: string; sdp: string } | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      ontrack: ((event: { track: unknown }) => void) | null = null;
      addTransceiver = vi.fn();
      setRemoteDescription = vi.fn(async () => undefined);
      setLocalDescription = vi.fn(async () => {
        this.localDescription = { type: "offer", sdp: ownSdp };
      });
      getSenders = vi.fn(() => [{ track: null, replaceTrack: vi.fn(async () => undefined) }]);
      close = vi.fn();
      constructor() {
        lastConnection = this;
      }
      createDataChannel() {
        return channel;
      }
    },
  );
  vi.useFakeTimers();
  window.dispatchEvent(new Event("DOMContentLoaded"));
  vi.useRealTimers();
});

it("re-enables Grant control after a refusal", async () => {
  const app = element<HTMLInputElement>("app");
  const grant = element<HTMLButtonElement>("grant");
  const notice = element<HTMLElement>("notice");
  app.value = "Example";
  grant.disabled = false;
  state.invoke.mockResolvedValueOnce({
    ok: false,
    message: "Computer use declined. Do not retry.",
  });
  grant.click();
  await vi.waitFor(() => expect(notice.textContent).toBe("Computer use declined. Do not retry."));
  expect(state.invoke).toHaveBeenCalledWith("share-grant", "Example");
  expect(grant.disabled).toBe(false);
});

it("re-enables Grant control when native control stops", () => {
  const grant = element<HTMLButtonElement>("grant");
  const notice = element<HTMLElement>("notice");
  grant.disabled = true;
  notice.textContent = "active";
  state.listeners.get("share-revoked")?.({});
  expect(grant.disabled).toBe(false);
  expect(state.peerSend).toHaveBeenCalledWith(
    JSON.stringify({ ok: false, message: "The host ended control." }),
  );
  expect(notice.textContent).toBe("Control ended. Grant control again to allow requests.");
});

it("keeps manual pairing independent of the signed-in relay", async () => {
  element<HTMLButtonElement>("host").click();
  await vi.waitFor(() =>
    expect(element<HTMLTextAreaElement>("out").value).toContain('"type":"offer"'),
  );
  expect(state.invoke).not.toHaveBeenCalledWith("share-relay-subscribe", expect.anything());
  expect(element<HTMLElement>("signedin").hidden).toBe(true);

  state.listeners.get("share-relay-closed")?.({}, "The connection closed.");
  expect(state.send).not.toHaveBeenCalledWith("share-stop");
});

it("hosts signed-in pairing with the connected environment encoded in the share code", async () => {
  mockHostAndSubscribe();
  element<HTMLButtonElement>("relay-host").click();
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-subscribe", expect.any(Object)),
  );
  const subscribeCall = state.invoke.mock.calls.find(
    ([channel]) => channel === "share-relay-subscribe",
  );
  expect(subscribeCall?.[1]).toEqual({
    sessionId,
    role: "host",
    environmentId: secondaryEnvironment,
  });
  expect(element<HTMLTextAreaElement>("relay-code").value).toBe(shareCode);
  expect(element<HTMLElement>("relay-outbox").hidden).toBe(false);
  expect(element<HTMLElement>("relay-join-box").hidden).toBe(true);
  expect(window.getComputedStyle(element("relay-join-box")).display).toBe("none");
  expect(lastConnection?.addTransceiver).not.toHaveBeenCalled();

  state.listeners.get("share-relay-delivery")?.(
    {},
    {
      fromSession: "client-2",
      signal: { type: "join", viewerName: "Sam" },
    },
  );
  expect(element<HTMLElement>("relay-request").hidden).toBe(false);
  expect(element<HTMLElement>("relay-status").textContent).toContain("Sam (client-2)");
  expect(lastConnection?.addTransceiver).not.toHaveBeenCalled();

  state.listeners.get("share-relay-delivery")?.(
    {},
    { fromSession: "client-2", signal: { type: "end", reason: "sharing-disabled" } },
  );
  expect(state.send).not.toHaveBeenCalledWith("share-stop");
  expect(element<HTMLElement>("relay-request").hidden).toBe(false);
  element<HTMLButtonElement>("relay-accept").click();
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-send", {
      sessionId,
      to: "viewer",
      signal: { type: "offer", sdp: "local-sdp" },
    }),
  );
  expect(lastConnection?.addTransceiver).toHaveBeenCalledWith("video", {
    direction: "sendonly",
  });
});

it("joins signed-in pairing as a viewer using the environment from the share code", async () => {
  state.invoke.mockResolvedValue({ ok: true });
  element<HTMLInputElement>("relay-code-in").value = shareCode;
  element<HTMLInputElement>("relay-name").value = "Sam";
  element<HTMLButtonElement>("relay-join").click();
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-subscribe", {
      sessionId,
      role: "viewer",
      environmentId: secondaryEnvironment,
    }),
  );
  state.listeners.get("share-relay-delivery")?.(
    {},
    { fromSession: "relay", signal: { type: "ready" } },
  );
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-send", {
      sessionId,
      to: "host",
      signal: { type: "join", viewerName: "Sam" },
    }),
  );

  state.listeners.get("share-relay-delivery")?.(
    {},
    { fromSession: "client-1", signal: { type: "offer", sdp: "host-offer" } },
  );
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-send", {
      sessionId,
      to: "host",
      signal: { type: "answer", sdp: "local-sdp" },
    }),
  );
  expect(lastConnection?.setRemoteDescription).toHaveBeenCalledWith({
    type: "offer",
    sdp: "host-offer",
  });
});

it("rejects legacy or malformed share codes without dialing any environment", async () => {
  state.invoke.mockResolvedValue({ ok: true });
  element<HTMLInputElement>("relay-code-in").value = "abcdefghijklmnopqrstuv";
  element<HTMLInputElement>("relay-name").value = "Sam";
  element<HTMLButtonElement>("relay-join").click();
  expect(element<HTMLElement>("relay-status").textContent).toBe("Enter a valid share code.");
  expect(state.invoke).not.toHaveBeenCalledWith("share-relay-subscribe", expect.anything());
  expect(element<HTMLElement>("relay-join-box").hidden).toBe(false);
});

it("reports a refused signed-in host subscription and leaves the manual flow available", async () => {
  state.invoke.mockImplementation(async (channel) => {
    if (channel === "share-relay-host") {
      return { ok: true, code: shareCode, sessionId, environmentId: secondaryEnvironment };
    }
    return {
      ok: false,
      message: "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
    };
  });
  element<HTMLButtonElement>("relay-host").click();
  await vi.waitFor(() =>
    expect(element<HTMLElement>("relay-status").textContent).toBe(
      "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
    ),
  );
  expect(element<HTMLButtonElement>("relay-host").hidden).toBe(false);
  expect(element<HTMLButtonElement>("relay-join").hidden).toBe(false);
  expect(element<HTMLButtonElement>("host").hidden).toBe(false);
  expect(element<HTMLElement>("relay-join-box").hidden).toBe(false);
});

it("refuses to create a host code without a connected environment", async () => {
  state.invoke.mockResolvedValueOnce({
    ok: false,
    message: "Sign in to p0code on this computer with a connected environment to host.",
  });
  element<HTMLButtonElement>("relay-host").click();
  await vi.waitFor(() =>
    expect(element<HTMLElement>("relay-status").textContent).toBe(
      "Sign in to p0code on this computer with a connected environment to host.",
    ),
  );
  expect(state.invoke).not.toHaveBeenCalledWith("share-relay-subscribe", expect.anything());
  expect(element<HTMLButtonElement>("relay-host").hidden).toBe(false);
  expect(element<HTMLElement>("relay-join-box").hidden).toBe(false);
  expect(element<HTMLElement>("relay-outbox").hidden).toBe(true);
});

it("returns to manual choices when a signed-in subscription is refused before ready", async () => {
  mockHostAndSubscribe();
  element<HTMLButtonElement>("relay-host").click();
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-subscribe", expect.any(Object)),
  );
  state.listeners.get("share-relay-closed")?.({}, "Screen sharing is off on this environment.");
  expect(state.send).not.toHaveBeenCalledWith("share-stop");
  expect(element<HTMLElement>("relay-status").textContent).toBe(
    "Screen sharing is off on this environment.",
  );
  expect(element<HTMLButtonElement>("relay-host").hidden).toBe(false);
  expect(element<HTMLButtonElement>("host").hidden).toBe(false);
});

it("stops signed-in sharing when the authenticated connection closes after ready", async () => {
  mockHostAndSubscribe();
  element<HTMLButtonElement>("relay-host").click();
  await vi.waitFor(() =>
    expect(state.invoke).toHaveBeenCalledWith("share-relay-subscribe", expect.any(Object)),
  );
  state.listeners.get("share-relay-delivery")?.(
    {},
    { fromSession: "relay", signal: { type: "ready" } },
  );
  state.listeners.get("share-relay-closed")?.({}, "Screen sharing is off on this environment.");
  expect(state.send).toHaveBeenCalledWith("share-stop");
  expect(element<HTMLElement>("relay-status").textContent).toBe(
    "Screen sharing is off on this environment.",
  );
});

it.each(["manual", "signed-in"])(
  "connects %s viewer consent to the selected thread and revokes pending actions",
  async (mode) => {
    state.invoke.mockReset();
    state.invoke.mockImplementation(async (...args: unknown[]) => {
      const channel = args[0];
      if (channel === "share-relay-subscribe" || channel === "share-relay-send")
        return { ok: true };
      if (channel === "share-agent-threads") {
        return {
          ok: true,
          message: "Choose",
          threads: [{ threadId: "thread-a", title: "Full-access builder" }],
        };
      }
      if (channel === "share-agent-grant") {
        return { ok: true, message: "Allowed by viewer." };
      }
      return undefined;
    });
    state.send.mockClear();
    state.peerSend.mockClear();
    if (mode === "manual") element<HTMLButtonElement>("join").click();
    else {
      element<HTMLInputElement>("relay-code-in").value = shareCode;
      element<HTMLInputElement>("relay-name").value = "Sam";
      element<HTMLButtonElement>("relay-join").click();
      await vi.waitFor(() =>
        expect(state.invoke).toHaveBeenCalledWith("share-relay-subscribe", {
          sessionId,
          role: "viewer",
          environmentId: secondaryEnvironment,
        }),
      );
      const deliver = state.listeners.get("share-relay-delivery")!;
      deliver({}, { fromSession: "relay", signal: { type: "ready" } });
      deliver({}, { fromSession: "client-1", signal: { type: "offer", sdp: "host-offer" } });
      await vi.waitFor(() =>
        expect(state.invoke).toHaveBeenCalledWith(
          "share-relay-send",
          expect.objectContaining({ signal: expect.objectContaining({ type: "answer" }) }),
        ),
      );
    }
    await state.channel.onopen?.();
    const select = element<HTMLSelectElement>("agentThread");
    await vi.waitFor(() => expect(select.options.length).toBe(2));
    const allow = element<HTMLButtonElement>("agentAllow");
    const stopAgent = element<HTMLButtonElement>("agentStop");
    expect(allow.disabled).toBe(true);
    expect(element<HTMLElement>("agentNotice").textContent).toContain("Waiting for the host");

    await state.channel.onmessage?.({
      data: JSON.stringify({ ok: true, message: "Control active" }),
    });
    select.value = "thread-a";
    select.dispatchEvent(new Event("change"));
    expect(allow.disabled).toBe(false);
    expect(stopAgent.hidden).toBe(true);

    allow.click();
    await vi.waitFor(() =>
      expect(state.invoke).toHaveBeenCalledWith(
        "share-agent-grant",
        expect.objectContaining({ threadId: "thread-a" }),
      ),
    );
    const grantCall = state.invoke.mock.calls.find(([channel]) => channel === "share-agent-grant");
    const binding = grantCall?.[1] as {
      readonly peerId: string;
      readonly sessionId: string;
      readonly grantId: string;
    };
    expect(stopAgent.hidden).toBe(false);
    expect(allow.disabled).toBe(true);

    state.peerSend.mockClear();
    state.listeners.get("share-agent-step")?.(
      {},
      {
        requestId: "step-1",
        step: { action: "press", ref: "c1" },
      },
    );
    expect(state.peerSend).toHaveBeenCalledWith(JSON.stringify({ action: "press", ref: "c1" }));
    await state.channel.onmessage?.({
      data: JSON.stringify({ ok: true, message: "c1 Button" }),
    });
    expect(state.send).toHaveBeenCalledWith("share-agent-step-result", {
      requestId: "step-1",
      ok: true,
      message: "c1 Button",
    });

    state.peerSend.mockClear();
    state.listeners.get("share-agent-step")?.(
      {},
      {
        requestId: "step-2",
        step: { action: "snapshot" },
      },
    );
    state.listeners.get("share-agent-cancel")?.({}, { requestId: "step-2" });
    expect(state.peerSend).toHaveBeenCalledWith(JSON.stringify({ action: "cancel" }));

    // Invalid refs are rejected before reaching the host.
    state.listeners.get("share-agent-step")?.(
      {},
      {
        requestId: "step-invalid",
        step: { action: "press", ref: "bad" },
      },
    );
    expect(state.send).toHaveBeenCalledWith("share-agent-step-result", {
      requestId: "step-invalid",
      ok: false,
      message: "Shared computer is not ready.",
    });

    state.send.mockClear();
    state.listeners.get("share-revoked")?.({});
    expect(state.send).toHaveBeenCalledWith("share-agent-revoke", {
      peerId: binding.peerId,
      sessionId: binding.sessionId,
      grantId: binding.grantId,
    });
    expect(allow.disabled).toBe(true);

    await state.channel.onmessage?.({
      data: JSON.stringify({ ok: true, message: "Control active again" }),
    });
    allow.click();
    await vi.waitFor(() =>
      expect(
        state.invoke.mock.calls.filter(([channel]) => channel === "share-agent-grant"),
      ).toHaveLength(2),
    );
    const secondGrant = state.invoke.mock.calls.filter(
      ([channel]) => channel === "share-agent-grant",
    )[1]?.[1] as { readonly grantId: string };
    state.send.mockClear();
    state.peerSend.mockClear();
    state.listeners.get("share-agent-step")?.(
      {},
      { requestId: "pending", step: { action: "press", ref: "c1" } },
    );
    stopAgent.click();
    expect(state.peerSend).toHaveBeenLastCalledWith(JSON.stringify({ action: "cancel" }));
    expect(allow.disabled).toBe(true);
    element<HTMLButtonElement>("stop").click();
    expect(state.send).toHaveBeenCalledWith("share-agent-revoke", {
      peerId: binding.peerId,
      sessionId: binding.sessionId,
      grantId: secondGrant.grantId,
    });
    expect(state.send).toHaveBeenCalledWith("share-stop");
  },
);

const candidate = "a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host generation 0";

it.each(["manual", "signed-in"])(
  "never answers a %s offer that comes from this computer",
  async (mode) => {
    state.invoke.mockResolvedValue({ ok: true });
    ownSdp = candidate;
    try {
      if (mode === "manual") {
        element<HTMLButtonElement>("join").click();
        element<HTMLTextAreaElement>("incoming").value = JSON.stringify({
          type: "offer",
          sdp: candidate,
        });
        element<HTMLButtonElement>("accept").click();
        await vi.waitFor(() =>
          expect(element("status").textContent).toContain("the computer you are using"),
        );
        expect(element<HTMLElement>("outbox").hidden).toBe(true);
        expect(element<HTMLTextAreaElement>("out").value).toBe("");
        return;
      }
      element<HTMLInputElement>("relay-code-in").value = shareCode;
      element<HTMLInputElement>("relay-name").value = "Sam";
      element<HTMLButtonElement>("relay-join").click();
      state.listeners.get("share-relay-delivery")?.(
        {},
        { fromSession: "client-1", signal: { type: "offer", sdp: candidate } },
      );
      await vi.waitFor(() =>
        expect(element("relay-status").textContent).toContain("the computer you are using"),
      );
      expect(state.invoke).toHaveBeenCalledWith("share-relay-close");
      expect(state.invoke).not.toHaveBeenCalledWith("share-relay-send", expect.anything());
    } finally {
      ownSdp = "local-sdp";
    }
  },
);
