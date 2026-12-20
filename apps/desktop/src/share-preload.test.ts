import { beforeAll, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    listeners,
    peerSend: vi.fn(),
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

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

beforeAll(() => {
  const channel = {
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onopen: null as (() => void) | null,
    readyState: "open",
    send: state.peerSend,
    close: vi.fn(),
  };
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      connectionState = "new";
      iceConnectionState = "new";
      sctp = { maxMessageSize: 65535 };
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      ontrack: ((event: { track: unknown }) => void) | null = null;
      createDataChannel() {
        return channel;
      }
      close() {}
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
