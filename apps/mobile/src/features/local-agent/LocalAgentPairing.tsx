export type LocalAgentPairingProps = {
  readonly disabled: boolean;
  readonly onPair: (host: string, code: string) => Promise<boolean>;
};

// Running agents on the phone goes through Termux, which only exists on Android.
export function LocalAgentPairing(_props: LocalAgentPairingProps) {
  return null;
}
