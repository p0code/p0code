import type { EnvironmentId, ExecutionEnvironmentDescriptor, ThreadId } from "@t3tools/contracts";
import type { AgentAwarenessState } from "@t3tools/shared/agentAwareness";
import type * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type { BridgeError } from "@t3tools/contracts";

export { BridgeError } from "@t3tools/contracts";
/** Link failures a retry can outlast without asking the user to sign in again. */
export const transientLinkErrors = new WeakSet<BridgeError>();

export type ActivityState = AgentAwarenessState;

export class BridgeContext extends Context.Service<
  BridgeContext,
  {
    readonly dataDir: string;
    readonly routeSecret: string;
    readonly reportStatus: Effect.Effect<void>;
    readonly storage: {
      readonly get: (key: string) => Effect.Effect<Option.Option<string>, BridgeError>;
      readonly set: (key: string, value: string) => Effect.Effect<void, BridgeError>;
      readonly remove: (key: string) => Effect.Effect<void, BridgeError>;
    };
    readonly environment: {
      readonly environmentId: Effect.Effect<EnvironmentId>;
      readonly descriptor: Effect.Effect<ExecutionEnvironmentDescriptor>;
      readonly localOrigin: Effect.Effect<string, BridgeError>;
    };
    readonly deviceAccess: {
      readonly issueCredential: (input: {
        readonly proofKeyThumbprint: string;
        readonly label: string;
      }) => Effect.Effect<
        { readonly credential: string; readonly expiresAt: DateTime.Utc },
        BridgeError
      >;
      readonly revokeAll: Effect.Effect<void>;
    };
    readonly agentActivity: {
      readonly changes: Stream.Stream<ThreadId>;
      readonly read: (threadId: ThreadId) => Effect.Effect<ActivityState | null, BridgeError>;
      readonly activeThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, BridgeError>;
    };
  }
>()("p0/t3Connect/context/BridgeContext") {}

export type BridgeRouteHandler = (
  body: unknown,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }>;
