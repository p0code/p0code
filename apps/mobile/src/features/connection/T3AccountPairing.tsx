export type T3AccountPairingProps = {
  readonly disabled: boolean;
  readonly onPair: (host: string, code: string) => Promise<boolean>;
};

// The optional device flow is Android-only. Other platforms keep upstream pairing.
export function T3AccountPairing(_props: T3AccountPairingProps) {
  return null;
}
