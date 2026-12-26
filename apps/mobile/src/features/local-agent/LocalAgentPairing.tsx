import type { EnvironmentId } from "@t3tools/contracts";

export type LocalAgentPairingProps = { readonly disabled: boolean } & (
  | { readonly onPair: (host: string, code: string) => Promise<boolean> }
  | {
      readonly environmentId: EnvironmentId;
      readonly onResume: () => Promise<unknown>;
      readonly onStop: () => Promise<unknown>;
    }
);

// Running agents on the phone goes through Termux, which only exists on Android.
export function LocalAgentPairing(_props: LocalAgentPairingProps) {
  return null;
}
