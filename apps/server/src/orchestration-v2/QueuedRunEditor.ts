import type { AuthSessionId } from "@t3tools/contracts";
import * as Context from "effect/Context";

/**
 * The client behind a dispatched command, checked under the thread's lock against the one that
 * holds the queued message. Unset for agents and other callers inside the server.
 */
export interface QueuedRunEditorValue {
  readonly sessionId: AuthSessionId;
  readonly socketId: string;
  /** The socket is gone: only a hold it took itself may be released. */
  readonly closing?: boolean;
  /** Whether the socket closed since. Its cleanup ran, so nothing would end a hold taken now. */
  readonly hasClosed?: () => boolean;
}

export const QueuedRunEditor = Context.Reference<QueuedRunEditorValue | undefined>(
  "p0/orchestration-v2/QueuedRunEditor",
  { defaultValue: () => undefined },
);

/**
 * Whether `editor` may end an edit that `holder` has open. The session decides, not the socket: a
 * client that reconnects must be able to save before the server notices that its old socket died.
 */
export const mayEndQueuedRunEdit = (
  holder: QueuedRunEditorValue | undefined,
  editor: QueuedRunEditorValue | undefined,
): boolean =>
  holder === undefined ||
  (editor?.closing === true
    ? editor.socketId === holder.socketId
    : editor?.sessionId === holder.sessionId);
