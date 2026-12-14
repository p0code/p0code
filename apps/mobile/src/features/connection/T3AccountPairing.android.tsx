import { requireOptionalNativeModule } from "expo";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import type { T3AccountPairingProps } from "./T3AccountPairing";

type Challenge = { readonly display: string; readonly link: string };
type Machine = { readonly label: string; readonly id: string; readonly origin: string };
const connect = requireOptionalNativeModule<{
  start(): string;
  begin(id: string): Promise<Challenge>;
  signIn(id: string): Promise<ReadonlyArray<Machine>>;
  pair(id: string, machine: string): Promise<{ origin: string; code: string } | null>;
  cancel(id: string): void;
}>("P0Connect");

export function T3AccountPairing({ disabled, onPair }: T3AccountPairingProps) {
  const gt = useGT();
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
    [],
  );
  if (!connect) return null;

  const reset = () => {
    if (attempt.current) connect.cancel(attempt.current);
    attempt.current = null;
    setBusy(false);
    setMachines(null);
    setChallenge(null);
    setMessage("");
  };
  const start = async () => {
    reset();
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
    if (!id || busy || disabled) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await connect.pair(id, machine.id);
      if (attempt.current !== id) return;
      if (!result) {
        setBusy(false);
        setMessage(gt`Approve this phone on the computer, then select it again.`);
        return;
      }
      reset();
      await onPair(result.origin, result.code);
    } catch {
      if (attempt.current !== id) return;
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
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            void Linking.openURL(challenge.link).catch(() =>
              setMessage(gt`Could not open the browser.`),
            )
          }
        >
          <Text className="font-p0-medium text-foreground">{gt`Confirm code ${{ code: challenge.display }} in your browser ↗`}</Text>
        </Pressable>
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
              className="py-2"
            >
              <Text className="font-p0-medium text-foreground">{machine.label}</Text>
              <Text className="text-sm text-foreground-muted">{machine.origin}</Text>
            </Pressable>
          ))
        )
      ) : !busy ? (
        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          onPress={() => void start()}
          className="py-2"
        >
          <Text className="font-p0-medium text-foreground">
            <T>Sign in with T3 Connect</T>
          </Text>
        </Pressable>
      ) : null}
      {busy ? (
        <Text className="text-foreground-muted">
          {challenge ? gt`Waiting for approval…` : gt`Connecting…`}
        </Text>
      ) : null}
      {message ? (
        <Text accessibilityLiveRegion="polite" className="text-danger-foreground">
          {message}
        </Text>
      ) : null}
      {busy || machines ? (
        <Pressable accessibilityRole="button" onPress={reset}>
          <Text className="text-foreground">
            <T>Cancel</T>
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
