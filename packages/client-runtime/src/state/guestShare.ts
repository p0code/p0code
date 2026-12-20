import { managedCapabilityDenial, type ServerConfig } from "@t3tools/contracts";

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
