import { EnvironmentId, type ScreenShareRelayCommand } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { decodeScreenShareCode } from "./ScreenShareCode.ts";
import { ScreenSharePairing } from "./ScreenSharePairing.ts";

const environmentId = EnvironmentId.make("environment-secondary");
const otherEnvironmentId = EnvironmentId.make("environment-primary");
const input = {
  sessionId: "abcdefghijklmnopqrstuv",
  role: "host" as const,
  environmentId,
};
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
  it("forwards subscribe, deliveries, pinned sends and unsubscribe through the renderer bridge", async () => {
    const { broker, commands } = setup();
    const deliver = vi.fn();
    const close = vi.fn();
    const result = broker.subscribePanel(input, { deliver, close });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(commands[0]).toEqual({
      type: "subscribe",
      subscriptionId: result.subscriptionId,
      environmentId,
      input: { sessionId: input.sessionId, role: "host" },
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
    expect(sendCommand.environmentId).toBe(environmentId);
    broker.receive({ type: "send-result", requestId: sendCommand.requestId, ok: true });
    await expect(sent).resolves.toBeUndefined();

    broker.unsubscribePanel(result.subscriptionId);
    expect(commands[2]).toEqual({
      type: "unsubscribe",
      subscriptionId: result.subscriptionId,
    });
  });

  it("encodes the connected host environment into a fresh share code", async () => {
    const { broker, commands } = setup();
    const pending = broker.createHostCode();
    const command = commands[0];
    expect(command?.type).toBe("host-environment");
    if (command?.type !== "host-environment") return;
    broker.receive({
      type: "host-environment-result",
      requestId: command.requestId,
      environmentId: otherEnvironmentId,
    });
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.environmentId).toBe(otherEnvironmentId);
    expect(decodeScreenShareCode(result.code)).toEqual({
      sessionId: result.sessionId,
      environmentId: otherEnvironmentId,
    });
  });

  it("reports a host-environment refusal without generating a code", async () => {
    const { broker, commands } = setup();
    const pending = broker.createHostCode();
    const command = commands[0];
    expect(command?.type).toBe("host-environment");
    if (command?.type !== "host-environment") return;
    broker.receive({
      type: "host-environment-result",
      requestId: command.requestId,
      environmentId: null,
      message: "No connected environment.",
    });
    await expect(pending).resolves.toEqual({ ok: false, message: "No connected environment." });
  });

  it("closes active panel sessions and fails pending sends and host codes when the renderer disconnects", async () => {
    const { broker, commands } = setup();
    const close = vi.fn();
    const result = broker.subscribePanel(input, { deliver: vi.fn(), close });
    expect(result.ok).toBe(true);
    const sent = broker.send(signal);
    const hostCode = broker.createHostCode();
    broker.clearRenderer();

    expect(close).toHaveBeenCalledWith("The connection to p0code closed. Signed-in pairing ended.");
    await expect(sent).rejects.toThrow("The connection to p0code closed");
    await expect(hostCode).resolves.toEqual({
      ok: false,
      message: "The connection to p0code closed. Signed-in pairing ended.",
    });
    expect(broker.subscribePanel(input, { deliver: vi.fn(), close: vi.fn() })).toEqual({
      ok: false,
      message: "Sign in to p0code on this computer to pair through the shared environment.",
    });
    expect(commands.length).toBeGreaterThan(0);
  });

  it("rejects invalid and unsupported relay input without calling the renderer", async () => {
    const { broker, commands } = setup();
    expect(
      broker.subscribePanel(
        { sessionId: "short", role: "host", environmentId },
        {
          deliver: vi.fn(),
          close: vi.fn(),
        },
      ),
    ).toEqual({ ok: false, message: "Invalid signed-in pairing request." });
    expect(
      broker.subscribePanel(
        { sessionId: input.sessionId, role: "host" },
        {
          deliver: vi.fn(),
          close: vi.fn(),
        },
      ),
    ).toEqual({ ok: false, message: "Invalid signed-in pairing request." });
    await expect(broker.send({ ...signal, to: "stranger" })).rejects.toThrow(
      "Invalid signed-in pairing signal.",
    );
    await expect(
      broker.send({ ...signal, signal: { type: "end", reason: "relay-closed" } }),
    ).rejects.toThrow("Invalid signed-in pairing signal.");
    expect(commands).toEqual([]);
  });

  it("delivers a server refusal and stops pinned sends after the subscription closes", async () => {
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
    await expect(broker.send(signal)).rejects.toThrow("No signed-in pairing is active.");
    broker.clearRenderer();
    await expect(broker.send(signal)).rejects.toThrow();
  });
});
