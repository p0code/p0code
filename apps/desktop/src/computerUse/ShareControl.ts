// @effect-diagnostics cryptoRandomUUID:off -- Synchronous Electron IPC session identifiers.
import type { ComputerUseRequest, ComputerUseReply } from "@t3tools/contracts";

type Input = ComputerUseRequest["input"];
export type Controller = {
  handle(
    request: ComputerUseRequest,
    ready: (requestId: string) => void,
  ): Promise<ComputerUseReply>;
  authorize(requestId: string): void;
  cancel?(requestId: string): void;
  onStop(listener: () => void): () => void;
};

// Only local UI may start or stop a grant. Never forward a peer's envelope.
export function remoteInput(raw: unknown): Input | undefined {
  if (typeof raw !== "string" || raw.length > 13000) return;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (!value || typeof value !== "object" || !("action" in value)) return;
  const { action } = value;
  const size = Object.keys(value).length;
  if (action === "snapshot" && size === 1) return { action };
  if (!("ref" in value) || typeof value.ref !== "string" || !/^c[1-9]\d{0,15}$/.test(value.ref))
    return;
  const ref = value.ref;
  if ((action === "press" || action === "scroll_into_view") && size === 2) return { action, ref };
  if (
    action === "fill" &&
    size === 3 &&
    "text" in value &&
    typeof value.text === "string" &&
    value.text.length <= 2000
  )
    return { action, ref, text: value.text };
}

/** The viewer may cancel its own pending request; the host cancels locally. */
export function remoteCancel(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 13000) return false;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).length === 1 && "action" in value && value.action === "cancel";
}

export function shareControl(controller: Controller, onRevoked?: () => void) {
  let active = false;
  let busy = false;
  let closed = false;
  let grant: symbol | undefined;
  let currentRequestId: string | undefined;
  const session = crypto.randomUUID();
  const unsubscribe = controller.onStop(() => {
    if (closed || !active) return;
    active = false;
    grant = undefined;
    onRevoked?.();
  });
  const call = (input: Input, authorizeGrant?: symbol) => {
    const requestId = crypto.randomUUID();
    currentRequestId = requestId;
    return controller
      .handle(
        {
          type: "computerUseV2",
          provider: "Remote viewer",
          threadId: "external-mcp",
          session,
          requestId,
          input,
        },
        (readyId) => {
          // The native prompt can outlive the local grant or sharing panel, so recheck
          // the host grant/session before letting the desktop act.
          if (
            authorizeGrant !== undefined &&
            readyId === requestId &&
            !closed &&
            active &&
            grant === authorizeGrant
          )
            controller.authorize(readyId);
        },
      )
      .finally(() => {
        if (currentRequestId === requestId) currentRequestId = undefined;
      });
  };
  async function run(input: Input) {
    if (closed || busy) return;
    busy = true;
    const authorizeGrant = active ? grant : undefined;
    try {
      const result = await call(input, authorizeGrant);
      if (closed) return;
      if (result.ok) {
        if (authorizeGrant === undefined) {
          active = true;
          grant = Symbol();
        } else if (!active || grant !== authorizeGrant) {
          return { ok: false, message: "Control ended." };
        }
      } else {
        const wasActive = active;
        active = false;
        grant = undefined;
        if (wasActive) onRevoked?.();
      }
      return { ok: result.ok, message: result.message };
    } finally {
      busy = false;
    }
  }
  return {
    grant(app: string) {
      if (!active && app.trim() && app.length <= 100)
        return run({ action: "start", app: app.trim() });
    },
    request(raw: unknown) {
      const input = remoteInput(raw);
      if (active && input) return run(input);
    },
    cancel() {
      if (closed || !busy || currentRequestId === undefined) return;
      controller.cancel?.(currentRequestId);
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      const hadGrant = active || busy;
      active = false;
      grant = undefined;
      if (hadGrant) void call({ action: "stop" });
    },
  };
}
