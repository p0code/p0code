import type { ScreenShareRelayCommand } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { ScreenSharePairing } from "./ScreenSharePairing.ts";

const input = { sessionId: "abcdefghijklmnopqrstuv", role: "host" as const };
const signal = {
  sessionId: "abcdefghijklmnopqrstuv",
  to: "viewer" as const,
  signal: { type: "offer", sdp: "v=0" },
};

function setup() {
  const commands: ScreenShareRelayCommand[] = [];
  const broker = new ScreenSharePairing();
  broker.attachRenderer((command) => commands.push(command));
  return { broker, commands };
}

describe("ScreenSharePairing", () => {
  it("forwards subscribe, deliveries, sends and unsubscribe through the renderer bridge", async () => {
    const { broker, commands } = setup();
    const deliver = vi.fn();
    const close = vi.fn();
    const result = broker.subscribePanel(input, { deliver, close });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(commands[0]).toEqual({
      type: "subscribe",
      subscriptionId: result.subscriptionId,
      input,
    });

    broker.receive({
      type: "delivery",
      subscriptionId: result.subscriptionId,
      delivery: { fromSession: "client-2", signal: { type: "join", viewerName: "Sam" } },
    });
    expect(deliver).toHaveBeenCalledWith({
      fromSession: "client-2",
      signal: { type: "join", viewerName: "Sam" },
    });

    const sent = broker.send(signal);
    const sendCommand = commands[1];
    expect(sendCommand?.type).toBe("send");
    if (sendCommand?.type !== "send") return;
    broker.receive({ type: "send-result", requestId: sendCommand.requestId, ok: true });
    await expect(sent).resolves.toBeUndefined();

    broker.unsubscribePanel(result.subscriptionId);
    expect(commands[2]).toEqual({
      type: "unsubscribe",
      subscriptionId: result.subscriptionId,
    });
  });

  it("closes active panel sessions and fails pending sends when the renderer disconnects", async () => {
    const { broker, commands } = setup();
    const close = vi.fn();
    const result = broker.subscribePanel(input, { deliver: vi.fn(), close });
    expect(result.ok).toBe(true);
    const sent = broker.send(signal);
    const sendCommand = commands[1];
    expect(sendCommand?.type).toBe("send");
    if (sendCommand?.type !== "send") return;
    broker.clearRenderer();

    expect(close).toHaveBeenCalledWith("The connection to p0code closed. Signed-in pairing ended.");
    await expect(sent).rejects.toThrow("The connection to p0code closed");
    expect(broker.subscribePanel(input, { deliver: vi.fn(), close: vi.fn() })).toEqual({
      ok: false,
      message: "Sign in to p0code on this computer to pair through the shared environment.",
    });
  });

  it("rejects invalid and unsupported relay input without calling the renderer", async () => {
    const { broker, commands } = setup();
    expect(
      broker.subscribePanel(
        { sessionId: "short", role: "host" },
        {
          deliver: vi.fn(),
          close: vi.fn(),
        },
      ),
    ).toEqual({ ok: false, message: "Invalid signed-in pairing request." });
    await expect(broker.send({ ...signal, to: "stranger" })).rejects.toThrow(
      "Invalid signed-in pairing signal.",
    );
    expect(commands).toEqual([]);
  });

  it("delivers a server refusal and removes the subscription", async () => {
    const { broker } = setup();
    const close = vi.fn();
    const result = broker.subscribePanel(input, { deliver: vi.fn(), close });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    broker.receive({
      type: "closed",
      subscriptionId: result.subscriptionId,
      message: "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
    });
    expect(close).toHaveBeenCalledWith(
      "Screen sharing is off on this environment. Turn it on in Settings → Labs.",
    );
    broker.clearRenderer();
    await expect(broker.send(signal)).rejects.toThrow();
  });
});
