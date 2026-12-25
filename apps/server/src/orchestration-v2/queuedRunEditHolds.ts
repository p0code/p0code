import type { AuthSessionId, OrchestrationV2Command, RunId, ThreadId } from "@t3tools/contracts";

/** The queued messages held for editing, across every socket of this server. */
export type QueuedRunEditHolds = Map<
  RunId,
  { readonly threadId: ThreadId; readonly socketId: string; readonly sessionId: AuthSessionId }
>;

/**
 * Whether a command would end an edit made on another device. A client that lost its hold may not
 * know that someone else took the message. The session decides, not the socket: a client that
 * reconnects must not wait for the server to notice that its old socket is dead.
 */
export function endsForeignEdit(
  holds: QueuedRunEditHolds,
  command: OrchestrationV2Command,
  sessionId: AuthSessionId,
): boolean {
  if (
    command.type !== "queued-run.edit" &&
    !(command.type === "queued-run.edit-hold" && !command.held)
  )
    return false;
  const hold = holds.get(command.runId);
  return hold !== undefined && hold.sessionId !== sessionId;
}

/** Follows a command the server accepted. */
export function recordEditHold(
  holds: QueuedRunEditHolds,
  command: OrchestrationV2Command,
  holder: { readonly socketId: string; readonly sessionId: AuthSessionId },
): void {
  switch (command.type) {
    case "queued-run.edit-hold":
      if (command.held) holds.set(command.runId, { threadId: command.threadId, ...holder });
      else holds.delete(command.runId);
      return;
    case "queued-run.edit":
    case "queued-run.start":
    case "queued-run.cancel":
      holds.delete(command.runId);
      return;
    case "queued-message.promote-to-steer":
      holds.delete(command.queuedRunId);
      return;
  }
}
