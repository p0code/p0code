import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Native computer use travels on the same private desktop pipes as preview commands.
export const ComputerUseInput = Schema.Struct({
  action: Schema.Literals(["start", "snapshot", "press", "fill", "scroll_into_view", "stop"]),
  app: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  ref: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
});
export const ComputerUseRequest = Schema.Struct({
  type: Schema.Literal("computerUseV2"),
  requestId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  provider: TrimmedNonEmptyString,
  session: TrimmedNonEmptyString,
  input: ComputerUseInput,
});
export type ComputerUseRequest = typeof ComputerUseRequest.Type;
export const ComputerUseReply = Schema.Struct({
  type: Schema.Literal("computerUseResult"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  message: Schema.String,
});
export type ComputerUseReply = typeof ComputerUseReply.Type;

export const RemoteComputerBinding = Schema.Struct({
  peerId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  grantId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type RemoteComputerBinding = typeof RemoteComputerBinding.Type;

/** Steps a manually paired WebRTC viewer accepts; host-side grants choose the app. */
export const RemoteComputerStep = Schema.Union([
  Schema.Struct({ action: Schema.Literal("snapshot") }),
  Schema.Struct({
    action: Schema.Literal("press"),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    action: Schema.Literal("scroll_into_view"),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    action: Schema.Literal("fill"),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    text: Schema.String.check(Schema.isMaxLength(2000)),
  }),
]);
export type RemoteComputerStep = typeof RemoteComputerStep.Type;

export const RemoteComputerThread = Schema.Struct({
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  title: Schema.String.check(Schema.isMaxLength(200)),
});
export type RemoteComputerThread = typeof RemoteComputerThread.Type;

export const RemoteComputerThreadsRequest = Schema.Struct({
  type: Schema.Literal("remoteComputerThreadsRequest"),
  requestId: TrimmedNonEmptyString,
});
export const RemoteComputerThreadsResult = Schema.Struct({
  type: Schema.Literal("remoteComputerThreadsResult"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  message: Schema.String,
  threads: Schema.Array(RemoteComputerThread),
});
export const RemoteComputerGrantEvent = Schema.Struct({
  type: Schema.Literal("remoteComputerGrant"),
  requestId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  ...RemoteComputerBinding.fields,
});
export const RemoteComputerGrantResult = Schema.Struct({
  type: Schema.Literal("remoteComputerGrantResult"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  message: Schema.String,
});
export const RemoteComputerGrantEnded = Schema.Struct({
  type: Schema.Literal("remoteComputerGrantEnded"),
  ...RemoteComputerBinding.fields,
  message: Schema.String,
});
export const RemoteComputerRevokeEvent = Schema.Struct({
  type: Schema.Literal("remoteComputerRevoke"),
  ...RemoteComputerBinding.fields,
});
export const RemoteComputerStepEvent = Schema.Struct({
  type: Schema.Literal("remoteComputerStep"),
  requestId: TrimmedNonEmptyString,
  ...RemoteComputerBinding.fields,
  step: RemoteComputerStep,
});
export const RemoteComputerCancel = Schema.Struct({
  type: Schema.Literal("remoteComputerCancel"),
  requestId: TrimmedNonEmptyString,
});
export const RemoteComputerStepResult = Schema.Struct({
  type: Schema.Literal("remoteComputerStepResult"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  message: Schema.String,
});
export type RemoteComputerThreadsRequest = typeof RemoteComputerThreadsRequest.Type;
export type RemoteComputerThreadsResult = typeof RemoteComputerThreadsResult.Type;
export type RemoteComputerGrantEvent = typeof RemoteComputerGrantEvent.Type;
export type RemoteComputerGrantResult = typeof RemoteComputerGrantResult.Type;
export type RemoteComputerGrantEnded = typeof RemoteComputerGrantEnded.Type;
export type RemoteComputerRevokeEvent = typeof RemoteComputerRevokeEvent.Type;
export type RemoteComputerStepEvent = typeof RemoteComputerStepEvent.Type;
export type RemoteComputerCancel = typeof RemoteComputerCancel.Type;
export type RemoteComputerStepResult = typeof RemoteComputerStepResult.Type;

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};

export const DesktopBrowserEvent = Schema.Union([
  ComputerUseReply,
  RemoteComputerThreadsRequest,
  RemoteComputerGrantEvent,
  RemoteComputerRevokeEvent,
  RemoteComputerStepResult,
  Schema.Struct({ type: Schema.Literal("computerUseReady"), requestId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("attached"), ...TabKey }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String,
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

export const DesktopBrowserCommand = Schema.Union([
  ComputerUseRequest,
  RemoteComputerThreadsResult,
  RemoteComputerGrantResult,
  RemoteComputerGrantEnded,
  RemoteComputerStepEvent,
  RemoteComputerCancel,
  Schema.Struct({ type: Schema.Literal("authorizeComputerUse"), requestId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("cancelComputerUse"), requestId: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** The size a streamed viewer asks for; the page takes it only while no desktop window shows it. */
  Schema.Struct({
    type: Schema.Literal("viewerSize"),
    ...TabKey,
    size: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  }),
  /** Whether an agent turn runs on the thread, so the tabs it uses stay focused between steps. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    threadId: TrimmedNonEmptyString,
    active: Schema.Boolean,
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;
