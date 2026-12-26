import * as Clipboard from "expo-clipboard";
import { requireOptionalNativeModule } from "expo";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import type { LocalAgentPairingProps } from "./LocalAgentPairing";
import {
  CHECK_INSTALLED_SCRIPT,
  LOCAL_ORIGIN,
  IDENTITY_SCRIPT,
  PAIR_SCRIPT,
  PAIR_RELAY_HOST_SCRIPT,
  SAVED_ID_SCRIPT,
  SETUP_SCRIPT,
  START_SCRIPT,
  STATUS_SCRIPT,
  STOP_SCRIPT,
  parsePairingCredential,
} from "./termuxScripts";

type RunResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly error: string | null;
};
type LocalAgent = {
  isTermuxInstalled(): boolean;
  hasPermission(): boolean;
  requestPermission(): Promise<{ readonly granted: boolean }>;
  openTermux(): boolean;
  launch(script: string, label: string): void;
  run(script: string, label: string, timeoutMs: number): Promise<RunResult>;
};

const TERMUX_RELEASES = "https://github.com/termux/termux-app/releases/latest";
// proot startup on a phone takes seconds, and the first server start migrates its database.
const READY_TIMEOUT_MS = 120_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readServerId(): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 3_000);
  try {
    const response = await fetch(LOCAL_ORIGIN + "/.well-known/t3/environment", {
      signal: abort.signal,
    });
    if (!response.ok || response.redirected) return null;
    const descriptor: unknown = await response.json();
    return descriptor &&
      typeof descriptor === "object" &&
      "environmentId" in descriptor &&
      typeof descriptor.environmentId === "string"
      ? descriptor.environmentId
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForServer(isCurrent: () => boolean): Promise<string | null> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline && isCurrent()) {
    const id = await readServerId();
    if (id) return id;
    await sleep(1_500);
  }
  return null;
}

function describeFailure(result: RunResult): string {
  return (result.error ?? result.stderr.trim().split("\n").slice(-3).join("\n")).trim();
}

export function LocalAgentPairing(props: LocalAgentPairingProps) {
  const { disabled } = props;
  const saved = "environmentId" in props ? props : null;
  const [allowRelay, setAllowRelay] = useState(false);
  const gt = useGT();
  const agent = requireOptionalNativeModule<LocalAgent>("P0LocalAgent");
  const attempt = useRef(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [permission, setPermission] = useState(() => agent?.hasPermission() ?? false);
  const [verifiedId, setVerifiedId] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drop a pending start when the screen goes away; the server keeps running in Termux
  useEffect(
    () => () => {
      attempt.current += 1;
    },
    [],
  );
  if (!agent) return null;

  const step = async (label: string, run: (isCurrent: () => boolean) => Promise<void>) => {
    const id = ++attempt.current;
    const isCurrent = () => attempt.current === id;
    setBusy(label);
    setMessage("");
    try {
      await run(isCurrent);
    } catch (error) {
      if (isCurrent()) setMessage(error instanceof Error ? error.message : String(error));
    }
    if (isCurrent()) setBusy(null);
  };

  const grant = () =>
    step(gt`Waiting for permission…`, async () => {
      const result = await agent.requestPermission();
      setPermission(result.granted || agent.hasPermission());
      if (!result.granted) setMessage(gt`Allow it in Android settings under p0code's permissions.`);
    });

  const start = () =>
    step(gt`Starting the server in Termux…`, async (isCurrent) => {
      const installed = await agent.run(CHECK_INSTALLED_SCRIPT, "p0code: check setup", 30_000);
      if (!isCurrent()) return;
      if (installed.error) return setMessage(describeFailure(installed));
      if (installed.exitCode !== 0 || !installed.stdout.includes("installed")) {
        return setMessage(gt`p0 is not installed in Termux yet. Run the setup command first.`);
      }
      if (saved) {
        const stored = await agent.run(SAVED_ID_SCRIPT, "p0code: verify saved server", 30_000);
        if (!isCurrent()) return;
        if (stored.error || stored.exitCode !== 0 || stored.stdout.trim() !== saved.environmentId) {
          return setMessage(gt`This Termux installation does not match the saved environment.`);
        }
      }
      const status = await agent.run(STATUS_SCRIPT, "p0code: status", 60_000);
      if (!isCurrent()) return;
      if (status.error || status.exitCode === null) return setMessage(describeFailure(status));
      if (status.exitCode !== 0) agent.launch(START_SCRIPT, "p0code server");
      const environmentId = await waitForServer(isCurrent);
      if (!environmentId) {
        if (isCurrent()) {
          setMessage(
            gt`The server did not answer. Its log is p0-local.log in Termux's temporary folder.`,
          );
        }
        return;
      }
      if (!isCurrent()) return;
      const identity = await agent.run(IDENTITY_SCRIPT, "p0code: verify local server", 30_000);
      if (!isCurrent()) return;
      if (
        identity.error ||
        identity.exitCode !== 0 ||
        identity.stdout.trim() !== environmentId ||
        (saved && environmentId !== saved.environmentId)
      ) {
        return setMessage(gt`The server on port 3773 does not match this Termux installation.`);
      }
      if ("environmentId" in props) {
        await props.onResume();
        return;
      }
      setVerifiedId(environmentId);
      const pairing = await agent.run(
        allowRelay ? PAIR_RELAY_HOST_SCRIPT : PAIR_SCRIPT,
        "p0code: pair this phone",
        60_000,
      );
      const code = parsePairingCredential(pairing.stdout);
      if (pairing.error || pairing.exitCode !== 0 || !code)
        return setMessage(describeFailure(pairing) || gt`Could not create a pairing code.`);
      if (!isCurrent()) return;
      // The shared form shows the server's error when connecting fails.
      await props.onPair(LOCAL_ORIGIN, code);
    });

  const stop = () =>
    step(gt`Stopping…`, async (isCurrent) => {
      const expectedId = saved?.environmentId ?? verifiedId;
      if (!expectedId) return;
      const [identity, listener] = await Promise.all([
        agent.run(IDENTITY_SCRIPT, "p0code: verify local server", 30_000),
        readServerId(),
      ]);
      if (!isCurrent()) return;
      if (
        identity.error ||
        identity.exitCode !== 0 ||
        listener !== expectedId ||
        identity.stdout.trim() !== expectedId
      ) {
        return setMessage(gt`No running Termux server matches this saved environment.`);
      }
      const result = await agent.run(STOP_SCRIPT, "p0code: stop server", 60_000);
      if (result.error || result.exitCode !== 0)
        return setMessage(describeFailure(result) || gt`No running p0code server found.`);
      if (!isCurrent()) return;
      setVerifiedId(null);
      if (saved) {
        await saved.onStop();
        setMessage(gt`Local server stopped.`);
      }
    });

  const copySetup = () =>
    step(gt`Copying…`, async () => {
      await Clipboard.setStringAsync(SETUP_SCRIPT);
      setMessage(gt`Copied. Paste it into Termux and wait for it to finish.`);
    });

  const installed = agent.isTermuxInstalled();
  const locked = disabled || busy !== null;

  return (
    <View className="gap-3 rounded-[26px] bg-grouped-card p-4">
      <Text className="font-p0-medium text-foreground">
        {saved ? gt`Local server on this phone` : gt`Run agents on this phone`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {saved ? (
          <T>
            Resume with your saved connection. Stopping the server interrupts agents and disconnects
            every device.
          </T>
        ) : (
          <T>
            Experimental. Runs the p0code server and its agents inside Termux, in a Debian system
            from proot-distro. Agents get what Termux can reach, not this app. The server only
            listens on this phone.
          </T>
        )}
      </Text>
      {!saved && !open ? (
        <Button fullWidth disabled={disabled} label={gt`Set up`} onPress={() => setOpen(true)} />
      ) : !installed ? (
        <>
          <Text className="text-sm text-foreground">
            <T>Install Termux from GitHub or F-Droid, then come back here.</T>
          </Text>
          <Button
            fullWidth
            label={gt`Get Termux ↗`}
            onPress={() => void Linking.openURL(TERMUX_RELEASES)}
          />
        </>
      ) : (
        <>
          {!saved ? (
            <>
              <Text className="text-sm text-foreground">
                <T>
                  1. Copy the setup command, paste it into Termux, and let it finish. It installs
                  Debian and p0, and enables external commands for apps with Termux permission. Sign
                  in to your provider inside Debian with proot-distro login p0code.
                </T>
              </Text>
              <View className="flex-row gap-2">
                <View className="flex-1">
                  <Button
                    fullWidth
                    tone="secondary"
                    disabled={locked}
                    label={gt`Copy setup`}
                    onPress={() => void copySetup()}
                  />
                </View>
                <View className="flex-1">
                  <Button
                    fullWidth
                    tone="secondary"
                    disabled={locked}
                    label={gt`Open Termux`}
                    onPress={() => void agent.openTermux()}
                  />
                </View>
              </View>
            </>
          ) : null}
          {!permission ? (
            <>
              <Text className="text-sm text-foreground">
                <T>Allow p0code to run commands in Termux.</T>
              </Text>
              <Button
                fullWidth
                disabled={locked}
                label={gt`Allow Termux commands`}
                onPress={() => void grant()}
              />
            </>
          ) : (
            <>
              {!saved ? (
                <ListToggleRow
                  label={gt`Allow relay setup`}
                  description={gt`Let this phone configure a self-hosted relay so you can control its agents from another device. Link the relay later in Settings → Environments.`}
                  disabled={locked}
                  value={allowRelay}
                  onValueChange={setAllowRelay}
                />
              ) : null}
              <Button
                fullWidth
                tone="primary"
                disabled={locked}
                label={
                  saved ? gt`Start or resume` : verifiedId ? gt`Connect` : gt`Start and connect`
                }
                onPress={() => void start()}
              />
              {saved || verifiedId ? (
                <Button
                  fullWidth
                  tone="text"
                  disabled={locked}
                  label={gt`Stop local server`}
                  onPress={() => void stop()}
                />
              ) : null}
            </>
          )}
        </>
      )}
      {busy ? (
        <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
          {busy}
        </Text>
      ) : null}
      {message ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {message}
        </Text>
      ) : null}
    </View>
  );
}
