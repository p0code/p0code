import type { McpInvocationScope } from "./McpInvocationContext.ts";

export type Caller = Pick<McpInvocationScope, "environmentId" | "thread" | "client">;

export type RemoteComputerPolicy = {
  readonly mode: "plan" | "default";
  readonly cancelled: AbortSignal;
  readonly enteredPlan: AbortSignal;
};

type Step =
  | { action: "snapshot" }
  | { action: "press" | "scroll_into_view"; ref: string }
  | { action: "fill"; ref: string; text: string };

interface Binding {
  readonly peerId: string;
  readonly sessionId: string;
  readonly grantId: string;
}

export type RemoteComputerTransport = (
  request: Binding & { readonly step: Step },
  signal: AbortSignal,
) => Promise<{ ok: boolean; message: string }>;

export interface ViewerGrant extends Binding {
  readonly viewerOptIn: true;
  readonly hostApprovedAgentControl: true;
  readonly connected: true;
  readonly expiresAt: number;
  /** Abort permanently on channel loss, either side stopping, or grant replacement. */
  readonly revoked: AbortSignal;
}

export function remoteComputerOwnerKey({ environmentId, thread, client }: Caller) {
  return identity({ environmentId, thread, client });
}

function identity({ environmentId, thread, client }: Caller) {
  if (
    client ||
    !thread ||
    !environmentId.trim() ||
    !thread.threadId.trim() ||
    !thread.providerInstanceId.trim() ||
    !thread.providerSessionId.trim()
  ) {
    throw new Error("A local agent thread is required.");
  }
  return JSON.stringify([
    environmentId,
    thread.threadId,
    thread.providerInstanceId,
    thread.providerSessionId,
  ]);
}

// Reconstruct plain data at the boundary. Never forward raw agent arguments.
function decodeStep(value: unknown): Step {
  if (value && typeof value === "object" && "action" in value) {
    const { action } = value;
    if (action === "snapshot") return { action };
    if ("ref" in value) {
      const { ref } = value;
      if (typeof ref === "string" && /^c[1-9]\d{0,15}$/.test(ref)) {
        if (action === "press" || action === "scroll_into_view") return { action, ref };
        if (action === "fill" && "text" in value) {
          const { text } = value;
          if (typeof text === "string" && text.length <= 2000) return { action, ref, text };
        }
      }
    }
  }
  throw new Error("Unsupported remote computer step.");
}

/**
 * Trusted viewer integration only. Never construct a grant from tool arguments.
 * Keep one handle per approval. The transport must pin the channel and grant,
 * honor cancellation before delivery and propagate cancellation to the host.
 */
export function bindRemoteComputerUse(
  owner: Caller,
  grant: ViewerGrant,
  send: RemoteComputerTransport,
) {
  const key = identity(owner);
  const { peerId, sessionId, grantId, expiresAt, revoked } = grant;
  // @effect-diagnostics-next-line globalDate:off -- Viewer grants use absolute wall-clock deadlines outside Effect.
  const remaining = expiresAt - Date.now();
  if (
    grant.viewerOptIn !== true ||
    grant.hostApprovedAgentControl !== true ||
    grant.connected !== true ||
    revoked.aborted ||
    !peerId.trim() ||
    !sessionId.trim() ||
    !grantId.trim() ||
    !Number.isSafeInteger(expiresAt) ||
    remaining <= 0 ||
    remaining > 0x7fffffff
  ) {
    throw new Error("An active remote agent approval is required.");
  }

  const stopped = new AbortController();
  const lifetime = AbortSignal.any([stopped.signal, revoked]);
  const stop = () => stopped.abort();
  // @effect-diagnostics-next-line globalTimers:off -- Expire the viewer handle even between agent invocations.
  const timer = setTimeout(stop, remaining);
  timer.unref();
  lifetime.addEventListener("abort", () => clearTimeout(timer), { once: true });
  let busy = false;

  return {
    stop,
    signal: lifetime,
    async run(
      caller: Caller,
      target: Binding,
      input: unknown,
      // Supplied by the server. Abort on request cancellation or loss of the mode watch.
      policy: RemoteComputerPolicy,
    ) {
      if (
        identity(caller) !== key ||
        target.peerId !== peerId ||
        target.sessionId !== sessionId ||
        target.grantId !== grantId
      )
        throw new Error("Remote session mismatch.");
      const step = decodeStep(input);
      const signals = [lifetime, policy.cancelled];
      if (step.action !== "snapshot") {
        if (policy.mode !== "default") throw new Error("Plan mode permits snapshots only.");
        signals.push(policy.enteredPlan);
      }
      const signal = AbortSignal.any(signals);
      const check = () => {
        // @effect-diagnostics-next-line globalDate:off -- Viewer grants use absolute wall-clock deadlines outside Effect.
        if (Date.now() >= expiresAt) stop();
        signal.throwIfAborted();
      };
      check();
      if (busy) throw new Error("Remote step already pending.");
      busy = true;
      const cancelled = Promise.withResolvers<never>();
      const cancel = () => cancelled.reject(new Error("Remote step cancelled."));
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const result = await Promise.race([
          cancelled.promise,
          send({ peerId, sessionId, grantId, step }, signal),
        ]);
        check();
        return result;
      } finally {
        signal.removeEventListener("abort", cancel);
        busy = false;
      }
    },
  };
}
