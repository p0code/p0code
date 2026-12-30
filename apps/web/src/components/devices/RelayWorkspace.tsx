import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type SelfRelayStatus,
  isEnvironmentAllowedInActiveProfile,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useContext, useEffect, useEffectEvent } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { connectPairing } from "~/connection/onboarding";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { relayPeersAtom, type RelayPeer } from "~/state/addableMachines";
import { useDevicesSupported, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironmentSessionId } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

const Choice = Schema.NullOr(
  Schema.Struct({
    relayUrl: Schema.String,
    slug: Schema.String,
    accountName: Schema.String,
    // Remember completed joins so removing a saved machine does not silently add it back.
    handled: Schema.Array(Schema.String),
  }),
);
type Choice = typeof Choice.Type;

function useChoice(environmentId: EnvironmentId) {
  const session = useEnvironmentSessionId(environmentId);
  const [choice, setChoice] = useLocalStorage(
    JSON.stringify(["p0code:relay-workspace", environmentId, session]),
    null,
    Choice,
  );
  return { choice, setChoice, session };
}

function matches(choice: Choice, relay: SelfRelayStatus | null) {
  return (
    choice !== null &&
    relay?.linked &&
    relay.connected &&
    !relay.tlsModeChanged &&
    relay.relayUrl === choice.relayUrl &&
    relay.slug === choice.slug &&
    relay.accountName === choice.accountName
  );
}

export const joiningRelayOrigin = Atom.make<string | null>(null);

export function RelayWorkspaceSwitch({
  environmentId,
  relay,
}: {
  environmentId: EnvironmentId;
  relay: SelfRelayStatus;
}) {
  const { choice, setChoice, session } = useChoice(environmentId);
  const canPair = useAtomValue(serverEnvironment.relayPairPeer.permissionAtom(environmentId));
  const { accountName, slug, relayUrl } = relay;
  if (
    !canPair ||
    !session ||
    !relay.connected ||
    !accountName ||
    !slug ||
    !relayUrl ||
    relay.tlsModeChanged ||
    !relay.pairablePeerOrigins
  )
    return null;
  return (
    <label className="flex cursor-pointer items-center gap-4 border-b px-5 py-3">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">
          <T>Connect all relay machines</T>
        </span>
        <span className="block text-xs text-muted-foreground" id="relay-workspace-description">
          <T>
            Add machines with account pairing enabled to this sidebar as they come online. Turning
            this off keeps saved connections.
          </T>
        </span>
      </span>
      <Switch
        checked={Boolean(matches(choice, relay))}
        aria-describedby="relay-workspace-description"
        onCheckedChange={(on) =>
          setChoice(on ? { accountName, slug, relayUrl, handled: [] } : null)
        }
      />
    </label>
  );
}

/** Keep discovery alive outside the Devices dialog only for an opted-in session. */
export function RelayWorkspaceSync() {
  const primary = usePrimaryEnvironmentId();
  const supported = useDevicesSupported();
  return primary && supported ? <WorkspaceSession key={primary} environmentId={primary} /> : null;
}

function WorkspaceSession({ environmentId }: { environmentId: EnvironmentId }) {
  const { choice, setChoice, session } = useChoice(environmentId);
  const canPair = useAtomValue(serverEnvironment.relayPairPeer.permissionAtom(environmentId));
  const relay = useEnvironmentQuery(
    choice && session && canPair
      ? serverEnvironment.relayStatus({ environmentId, input: {} })
      : null,
  );
  const catalogReady = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady && !catalog.storageCatalogError,
  );
  const enabled = catalogReady && relay.isSuccess && matches(choice, relay.data);
  const origins = enabled ? relay.data?.pairablePeerOrigins : undefined;
  const peers = useEnvironmentQuery(
    origins?.length ? relayPeersAtom(JSON.stringify(origins)) : null,
  );
  const registry = useContext(RegistryContext);
  const issue = useAtomCommand(serverEnvironment.relayPairPeer, { reportFailure: false });
  const pair = useAtomCommand(connectPairing, { reportFailure: false });
  const gt = useGT();

  const join = useEffectEvent(async (peer: RelayPeer, signal: AbortSignal) => {
    if (!choice || !origins?.includes(peer.origin) || choice.handled.includes(peer.origin)) return;
    // Only an explicit Connect may offer to change the active profile.
    if (
      !isEnvironmentAllowedInActiveProfile(
        registry.get(primaryServerSettingsAtom),
        peer.environmentId,
      )
    )
      return;
    const host = peer.origin;
    const alreadySaved = () =>
      environmentId === peer.environmentId ||
      registry.get(environmentCatalog.catalogValueAtom).entries.has(peer.environmentId);
    if (!alreadySaved()) {
      registry.set(joiningRelayOrigin, host);
      const { accountName, slug } = choice;
      const issued = await issue(
        {
          environmentId,
          input: {
            environmentId: peer.environmentId,
            host,
            workspace: { accountName, slug },
          },
        },
        { signal },
      );
      if (signal.aborted) return;
      if (!alreadySaved()) {
        const result =
          issued._tag === "Success" && issued.value.host === host
            ? await pair(
                {
                  host,
                  expectedEnvironmentId: peer.environmentId,
                  pairingCode: issued.value.pairingCode,
                },
                { signal },
              )
            : null;
        if (signal.aborted) return;
        if (result?._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt`Could not connect`,
            description: peer.label || host,
          });
          return;
        }
      }
    }
    setChoice((current) =>
      current && matches(current, relay.data) && !current.handled.includes(host)
        ? { ...current, handled: [...current.handled, host] }
        : current,
    );
  });

  const refreshPeers = useEffectEvent(() => peers.refresh());
  const directory = enabled && peers.isSuccess ? peers.data : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the saved environment catalog with the authenticated relay directory
  useEffect(() => {
    if (!directory || !session) return;
    const controller = new AbortController();
    let retry: number | undefined;
    const sync = async () => {
      for (const peer of directory) {
        if (controller.signal.aborted) return;
        if (peer) await join(peer, controller.signal);
      }
      if (controller.signal.aborted) return;
      registry.set(joiningRelayOrigin, null);
      // The tunnel can become visible before the machine's HTTP server is ready.
      if (directory.includes(null)) retry = window.setTimeout(() => refreshPeers(), 30_000);
    };
    void sync();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      registry.set(joiningRelayOrigin, null);
    };
  }, [directory, registry, session]);
  return null;
}
