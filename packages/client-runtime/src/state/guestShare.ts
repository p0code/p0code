import {
  type AuthMcpClientAccess,
  type AuthPairingCredentialResult,
  managedCapabilityDenial,
  parseMcpApprovalCode,
  type ServerConfig,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { parseUrl } from "@t3tools/shared/url";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { connectionRoutes, routeHttpBaseUrl } from "../connection/routes.ts";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links are on (Settings > Sharing & access). The server refuses links while sharing is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}

/** An agent on another device needs HTTPS. Only the origin travels to it, never route secrets. */
export function shareableMcpUrl(input: {
  readonly relayOrigin: string | null;
  readonly connectedHttpBaseUrl: string | null;
  readonly entry: ConnectionCatalogEntry | null;
}): string | null {
  const bases = [
    input.relayOrigin,
    input.connectedHttpBaseUrl,
    ...(input.entry === null ? [] : connectionRoutes(input.entry).map(routeHttpBaseUrl)),
  ];
  for (const base of bases) {
    const url = base && parseUrl(base);
    if (
      url &&
      url.protocol === "https:" &&
      !isLocalLoopbackHost(url.hostname) &&
      !isWildcardHost(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    ) {
      return `${url.origin}/mcp`;
    }
  }
  return null;
}

export function isMcpApprovalFor(
  issued: AuthPairingCredentialResult,
  access: AuthMcpClientAccess,
): boolean {
  return (
    issued.purpose === undefined &&
    issued.access === access &&
    parseMcpApprovalCode(issued.credential)?.access === access
  );
}
