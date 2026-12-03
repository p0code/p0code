import { AuthRelayConfigureScope, type EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { hostedAppUrlFromBridgeStatus } from "./bridgeHostedAppUrl";

export function useT3ConnectBridgeHostedAppUrl(environmentId: EnvironmentId | null): string | null {
  const canConfigure = useEnvironmentScope(environmentId, AuthRelayConfigureScope);
  const status = useEnvironmentQuery(
    environmentId && canConfigure
      ? serverEnvironment.t3Connect({ environmentId, input: {} })
      : null,
  );
  return hostedAppUrlFromBridgeStatus(status.data ?? null);
}
