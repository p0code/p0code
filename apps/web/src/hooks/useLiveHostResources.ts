import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type HostResourcesSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";

import { useServerConfigs } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("live-host-resources:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

export type LiveHostResources =
  | { readonly status: "ready"; readonly snapshot: HostResourcesSnapshot }
  | { readonly status: "disconnected" | "unsupported" | "denied" | "loading" | "failed" };

/** CPU, memory, disks and uptime of a machine, polled while the caller is mounted and visible. */
export function useLiveHostResources(
  environmentId: EnvironmentId,
  { paused = false }: { readonly paused?: boolean } = {},
): LiveHostResources {
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const capabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  // A server that lacks or refuses the RPC would reject every poll, quietly and forever.
  const supported = capabilities?.hostResources === true;
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const result = useAtomValue(
    supported && !denied && !paused && documentVisible
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected) return { status: "disconnected" };
  if (capabilities !== undefined && !supported) return { status: "unsupported" };
  if (denied) return { status: "denied" };
  if (result._tag === "Failure") return { status: "failed" };
  if (sample === null || sample === staleSample) return { status: "loading" };
  return { status: "ready", snapshot: sample };
}
