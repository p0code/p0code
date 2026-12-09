import { AuthRelayConfigureScope, type BridgeDevice } from "@t3tools/contracts";

import { usePrimaryEnvironment } from "./environments";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";

const NO_DEVICES: ReadonlyArray<BridgeDevice> = [];

/**
 * The environments on the T3 Connect account this app's primary environment's bridge is signed
 * in to, this one included (`current`). Asks the relay only while `enabled` and signed in.
 */
export function useT3ConnectDevices(enabled = true) {
  const primary = usePrimaryEnvironment();
  const environmentId =
    primary?.serverConfig?.environment.capabilities.t3Connect === true
      ? primary.environmentId
      : null;
  const canManage = useEnvironmentScope(environmentId, AuthRelayConfigureScope);
  const status = useEnvironmentQuery(
    enabled && canManage && environmentId !== null
      ? serverEnvironment.t3Connect({ environmentId, input: {} })
      : null,
  ).data;
  const signedIn = status?.enabled === true && status.signedIn;
  const query = useEnvironmentQuery(
    signedIn && environmentId !== null
      ? serverEnvironment.t3ConnectDevices({ environmentId, input: {} })
      : null,
  );
  return {
    /** The environment whose bridge answers for T3 Connect. */
    bridgeEnvironmentId: environmentId,
    signedIn,
    devices: query.data?.devices ?? NO_DEVICES,
    error: query.error,
    isPending: query.isPending,
    refresh: query.refresh,
  };
}

/** The host an address names, or the address itself when it is not a URL. */
export function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}
