import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { bindRemoteComputerUse, type RemoteComputerTransport } from "./remoteComputerUse.ts";

const owner = {
  environmentId: EnvironmentId.make("viewer"),
  thread: {
    threadId: ThreadId.make("thread"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "agent",
  },
  client: undefined,
};
const target = { peerId: "host", sessionId: "connection", grantId: "approval" };
const press = { action: "press", ref: "c1" };

function setup() {
  vi.useFakeTimers({ now: 0 });
  const disconnect = new AbortController();
  const plan = new AbortController();
  const grant = {
    ...target,
    viewerOptIn: true,
    hostApprovedAgentControl: true,
    connected: true,
    expiresAt: 1000,
    revoked: disconnect.signal,
  } as const;
  const policy = {
    mode: "default",
    cancelled: new AbortController().signal,
    enteredPlan: plan.signal,
  } as const;
  const send = vi.fn<RemoteComputerTransport>().mockResolvedValue({ ok: true, message: "done" });
  const handle = bindRemoteComputerUse(owner, grant, send);
  return { grant, policy, send, handle, disconnect, plan };
}
afterEach(() => {
  vi.useRealTimers();
});

it("requires both approvals and a live connection", () => {
  const { grant, send, disconnect } = setup();
  for (const field of ["viewerOptIn", "hostApprovedAgentControl", "connected"] as const) {
    expect(() => bindRemoteComputerUse(owner, { ...grant, [field]: false }, send)).toThrow();
  }
  disconnect.abort();
  expect(() => bindRemoteComputerUse(owner, grant, send)).toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("pins the local agent and each remote approval, and only sends known fields", async () => {
  const { handle, policy, send } = setup();
  for (const field of Object.keys(target)) {
    await expect(
      handle.run(owner, { ...target, [field]: "other" }, press, policy),
    ).rejects.toThrow();
  }
  const other = { ...owner, thread: { ...owner.thread, providerSessionId: "new" } };
  await expect(handle.run(other, target, press, policy)).rejects.toThrow();
  for (const input of [
    { action: "start" },
    { action: "key" },
    { action: "fill", ref: "c1", text: "a".repeat(2001) },
    { action: "press" },
    { action: "press", ref: "r1" },
  ]) {
    await expect(handle.run(owner, target, input, policy)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
  await handle.run(owner, target, { ...press, key: "x" }, policy);
  expect(send.mock.calls[0]?.[0]).toEqual({ ...target, step: press });
});

it("permits only snapshots in Plan and interrupts a pending mutation on transition", async () => {
  const { handle, policy, send, plan } = setup();
  const restricted = { ...policy, mode: "plan" } as const;
  for (const action of ["press", "fill", "scroll_into_view"]) {
    await expect(
      handle.run(owner, target, { ...press, action, text: "abc" }, restricted),
    ).rejects.toThrow(/Plan/);
  }
  send.mockImplementationOnce(() => new Promise(() => {}));
  const pending = handle.run(owner, target, press, policy);
  await expect(handle.run(owner, target, press, policy)).rejects.toThrow(/pending/);
  plan.abort();
  await expect(pending).rejects.toThrow();
  expect(send.mock.calls[0]?.[1].aborted).toBe(true);
  await handle.run(owner, target, { action: "snapshot" }, restricted);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["stop", "disconnect", "expiry"])("ends pending and future steps on %s", async (event) => {
  const { handle, policy, send, disconnect } = setup();
  send.mockImplementationOnce(() => new Promise(() => {}));
  const pending = handle.run(owner, target, press, policy);
  if (event === "stop") handle.stop();
  else if (event === "disconnect") disconnect.abort();
  else vi.advanceTimersByTime(1000);
  await expect(pending).rejects.toThrow();
  expect(send.mock.calls[0]?.[1].aborted).toBe(true);
  await expect(handle.run(owner, target, press, policy)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
