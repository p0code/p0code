import { requireOptionalNativeModule } from "expo";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { T3AccountPairingProps } from "./T3AccountPairing";

type Challenge = { readonly display: string; readonly link: string };
type Machine = { readonly label: string; readonly id: string; readonly origin: string };
type PairResult =
  | { readonly status: "paired"; readonly origin: string; readonly code: string }
  | { readonly status: "approval_pending" }
  | { readonly status: "pairing_code_required" };
type Connect = {
  start(): string;
  begin(id: string): Promise<Challenge>;
  signIn(id: string): Promise<ReadonlyArray<Machine>>;
  pair(id: string, machine: string): Promise<PairResult>;
  cancel(id: string): void;
};

export function T3AccountPairing({ disabled, onPair }: T3AccountPairingProps) {
  const gt = useGT();
  const connect = requireOptionalNativeModule<Connect>("P0Connect");
  const pairing = useRef(false);
  const attempt = useRef<string | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [machines, setMachines] = useState<ReadonlyArray<Machine> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the native device poll and ephemeral key on navigation
  useEffect(
    () => () => {
      if (attempt.current) connect?.cancel(attempt.current);
      attempt.current = null;
    },
    [connect],
  );
  if (!connect) return null;

  const reset = () => {
    if (attempt.current) connect.cancel(attempt.current);
    attempt.current = null;
    pairing.current = false;
    setBusy(false);
    setMachines(null);
    setChallenge(null);
    setMessage("");
  };
  const start = async () => {
    if (attempt.current || disabled) return;
    setMessage("");
    const id = connect.start();
    attempt.current = id;
    setBusy(true);
    try {
      const code = await connect.begin(id);
      if (attempt.current !== id) return;
      setChallenge(code);
      const results = await connect.signIn(id);
      if (attempt.current !== id) return;
      setChallenge(null);
      setMachines(results);
      setBusy(false);
    } catch {
      if (attempt.current !== id) return;
      reset();
      setMessage(gt`Sign-in failed or expired. Try again or use a pairing link.`);
    }
  };
  const pair = async (machine: Machine) => {
    const id = attempt.current;
    if (!id || pairing.current || busy || disabled) return;
    pairing.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await connect.pair(id, machine.id);
      if (attempt.current !== id) return;
      if (result.status === "approval_pending") {
        pairing.current = false;
        setBusy(false);
        setMessage(gt`Approve this phone on the computer, then select it again.`);
        return;
      }
      if (result.status === "pairing_code_required") {
        pairing.current = false;
        setBusy(false);
        setMessage(
          gt`T3 Connect rejected automatic pairing for this sign-in. Use a pairing code or pairing link from ${{ machine: machine.label }} instead.`,
        );
        return;
      }
      const connected = await onPair(result.origin, result.code);
      if (attempt.current !== id) return;
      if (connected) reset();
      else {
        // The shared form displays the server's error. Keep the account for a retry.
        pairing.current = false;
        setBusy(false);
      }
    } catch {
      if (attempt.current !== id) return;
      pairing.current = false;
      setBusy(false);
      setMessage(gt`Could not connect. Check that the machine is online.`);
    }
  };

  return (
    <View className="gap-3 rounded-[26px] bg-grouped-card p-4">
      <Text className="font-p0-medium text-foreground">
        <T>Unofficial T3 Connect</T>
      </Text>
      <Text className="text-sm text-foreground-muted">
        <T>
          Find machines on your T3 account. This optional route uses Clerk and T3 services. Traffic
          through Cloudflare is not end-to-end encrypted.
        </T>
      </Text>
      {challenge ? (
        <Button
          fullWidth
          tone="primary"
          label={gt`Confirm code ${{ code: challenge.display }} in your browser ↗`}
          onPress={() => {
            const id = attempt.current;
            void Linking.openURL(challenge.link).catch(() => {
              if (id && attempt.current === id) setMessage(gt`Could not open the browser.`);
            });
          }}
        />
      ) : machines ? (
        machines.length === 0 ? (
          <Text className="text-foreground">
            <T>No machines linked to this account.</T>
          </Text>
        ) : (
          machines.map((machine) => (
            <Pressable
              key={machine.id}
              disabled={busy || disabled}
              accessibilityRole="button"
              onPress={() => void pair(machine)}
              accessibilityState={{ disabled: busy || disabled }}
              className="min-h-[48px] justify-center rounded-xl px-2 py-2 active:bg-secondary"
            >
              <Text className="font-p0-medium text-foreground">{machine.label}</Text>
              <Text className="text-sm text-foreground-muted">{machine.origin}</Text>
            </Pressable>
          ))
        )
      ) : !busy ? (
        <Button
          fullWidth
          disabled={disabled}
          label={gt`Sign in with T3 Connect`}
          onPress={() => void start()}
        />
      ) : null}
      {busy ? (
        <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
          {challenge ? gt`Waiting for approval…` : gt`Connecting…`}
        </Text>
      ) : null}
      {message ? (
        <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
          {message}
        </Text>
      ) : null}
      {busy || machines ? (
        <Button tone="text" fullWidth label={gt`Cancel`} disabled={disabled} onPress={reset} />
      ) : null}
    </View>
  );
}
