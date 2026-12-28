import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthRelayReadScope,
  AuthStandardClientScopes,
  type SelfRelayStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { QrCode } from "@t3tools/shared/qrCode";
import { parseRelaySetupInput, relayWorking } from "@t3tools/shared/relaySetup";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Linking, Share, TextInput, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useDeadlinePassed } from "../../lib/clock";
import { serverEnvironment } from "../../state/server";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "../../state/session";
import { useEnvironmentServerConfig } from "../../state/entities";
import { SettingsSection } from "../settings/components/SettingsSection";

function PairingQr({ value }: { value: string }) {
  const gt = useGT();
  const qr = QrCode.encodeText(value, QrCode.Ecc.LOW);
  const modules: string[] = [];
  for (let y = 0; y < qr.size; y++)
    for (let x = 0; x < qr.size; x++)
      if (qr.getModule(x, y)) modules.push(`M${x + 4},${y + 4}h1v1h-1z`);
  return (
    <Svg
      accessibilityLabel={gt`Pairing QR code`}
      width={200}
      height={200}
      viewBox={`0 0 ${qr.size + 8} ${qr.size + 8}`}
      style={{ backgroundColor: "white" }}
    >
      <Path d={modules.join("")} fill="black" />
    </Svg>
  );
}

type EnvironmentProps = { readonly environmentId: EnvironmentId };

export function SelfRelaySection({ environmentId }: EnvironmentProps) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const supported = canRead && config?.environment.capabilities.selfRelay === true;
  const state = useEnvironmentQuery(
    supported ? serverEnvironment.relayStatus({ environmentId, input: {} }) : null,
  );
  const canLink = useAtomValue(serverEnvironment.relayLink.permissionAtom(environmentId));
  const [expanded, setExpanded] = useState(false);
  if (!supported) return null;
  const status = state.isSuccess ? state.data : null;
  return (
    <SettingsSection title={gt`Self-hosted relay`}>
      <View className="gap-3 p-4">
        {!status ? (
          <Text>{state.error ?? gt`Checking relay…`}</Text>
        ) : status.linked ? (
          <LinkedRelay
            key={status.publicOrigin}
            environmentId={environmentId}
            status={status}
            refresh={state.refresh}
          />
        ) : (
          <>
            <Text>
              <T>
                Control agents from another device through a relay you trust. The host connects out,
                so you can keep its server on loopback.
              </T>
            </Text>
            {!canLink ? (
              <Text className="text-sm text-foreground-muted">
                <T>
                  This connection cannot configure a relay. For a Termux host, pair again on the
                  host phone with Allow relay setup enabled.
                </T>
              </Text>
            ) : expanded ? (
              <RelaySetup environmentId={environmentId} refresh={state.refresh} />
            ) : (
              <Button label={gt`Set up remote access`} onPress={() => setExpanded(true)} />
            )}
          </>
        )}
      </View>
    </SettingsSection>
  );
}

function RelaySetup({ environmentId, refresh }: EnvironmentProps & { refresh: () => void }) {
  const gt = useGT();
  const link = useAtomCommand(serverEnvironment.relayLink, { reportFailure: false });
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [allowAccountPairing, setAllowAccountPairing] = useState(true);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const { relayUrl } = parseRelaySetupInput(address);
  const submit = async () => {
    if (pending || !relayUrl || !token.trim()) return;
    setPending(true);
    setFailed(false);
    const result = await link({
      environmentId,
      input: { relayUrl, token: token.trim(), allowAccountPairing },
    });
    setToken("");
    setPending(false);
    if (result._tag === "Success") refresh();
    else setFailed(true);
  };
  return (
    <>
      <Text className="text-sm text-foreground-muted">
        <T>
          Run p0relay connect on your relay. Paste the one-time setup link below, or enter the HTTPS
          address and enrollment token separately. Keep the setup link private.
        </T>
      </Text>
      <TextInput
        accessibilityLabel={gt`Relay setup link or HTTPS origin`}
        placeholder={gt`Relay setup link or HTTPS origin`}
        secureTextEntry
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={address}
        onChangeText={(text) => {
          const setup = parseRelaySetupInput(text);
          setAddress(setup.token ? setup.relayUrl : text);
          setToken(setup.token ?? "");
          setFailed(false);
        }}
        className="rounded-xl border border-border p-3 text-foreground"
      />
      {relayUrl && /^https?:\/\//i.test(address.trim()) ? (
        <Text>{relayUrl}</Text>
      ) : address && !relayUrl ? (
        <Text>
          <T>Check the setup link or HTTPS address.</T>
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt`Enrollment token`}
        placeholder={gt`Enrollment token`}
        secureTextEntry
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={token}
        onChangeText={setToken}
        className="rounded-xl border border-border p-3 text-foreground"
      />
      <ListToggleRow
        label={gt`Allow account pairing`}
        description={gt`If linked to an account, the relay operator and devices on that account can connect and run commands without a code.`}
        value={allowAccountPairing}
        disabled={pending}
        onValueChange={setAllowAccountPairing}
      />
      {failed ? (
        <Text>
          <T>Could not link the relay. Check the address and try a fresh setup link.</T>
        </Text>
      ) : null}
      <Button
        label={gt`Link relay`}
        tone="primary"
        loading={pending}
        disabled={!relayUrl || !token.trim()}
        onPress={() => void submit()}
      />
    </>
  );
}

function LinkedRelay({
  environmentId,
  status,
  refresh,
}: EnvironmentProps & {
  status: SelfRelayStatus;
  refresh: () => void;
}) {
  const gt = useGT();
  const canUnlink = useAtomValue(serverEnvironment.relayUnlink.permissionAtom(environmentId));
  const canPair = useAtomValue(
    serverEnvironment.relaySetAccountPairing.permissionAtom(environmentId),
  );
  const setPairing = useAtomCommand(serverEnvironment.relaySetAccountPairing);
  const [changingPairing, setChangingPairing] = useState(false);
  const canShare = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const unlink = useAtomCommand(serverEnvironment.relayUnlink);
  const [unlinking, setUnlinking] = useState(false);
  const readyOrigin =
    !unlinking && relayWorking(status) && status.publicOrigin?.startsWith("https://")
      ? status.publicOrigin
      : null;
  return (
    <>
      <Text selectable>{status.publicOrigin ?? status.relayUrl}</Text>
      <Text>
        {readyOrigin
          ? gt`Ready for remote access`
          : unlinking
            ? gt`Unlinking…`
            : !status.connected
              ? gt`Connecting to relay…`
              : !status.problem && !status.behindProxy && status.certificate === "pending"
                ? gt`Waiting for a trusted certificate…`
                : gt`Remote access is unavailable.`}
      </Text>
      {status.problem ? <Text selectable>{status.problem}</Text> : null}
      <ListToggleRow
        label={gt`Allow account pairing`}
        description={
          !canPair
            ? gt`Only a session with permission to configure the relay can change this setting.`
            : status.accountName
              ? gt`Only enable this on a trusted relay. The relay operator and anyone with access to ${status.accountName} or its devices can connect and run commands without a code. Changing this reconnects the relay. Existing sessions stay signed in.`
              : !status.connected || status.tlsModeChanged
                ? gt`Reconnect the relay to check account pairing.`
                : gt`The relay didn’t report a pairing account. Update the relay and p0code, then check that this machine is linked to an account.`
        }
        disabled={!canPair || !status.accountName || changingPairing || unlinking}
        value={status.accountPairingEnabled === true}
        onValueChange={async (enabled) => {
          const { relayUrl, slug, accountName } = status;
          if (!relayUrl || !slug || !accountName) return;
          setChangingPairing(true);
          await setPairing({ environmentId, input: { relayUrl, slug, accountName, enabled } });
          setChangingPairing(false);
          refresh();
        }}
      />
      {!status.behindProxy &&
      !status.tlsModeChanged &&
      status.certificate === "ready" &&
      status.caaRecords.length > 0 ? (
        <>
          <Text className="text-sm text-foreground-muted">
            <T>
              Publish these CAA records to pin the ACME account before relying on the relay. A DNS
              operator can remove the pin.
            </T>
          </Text>
          {status.caaRecords.map((record) => (
            <Text key={record} selectable>
              {record}
            </Text>
          ))}
        </>
      ) : null}
      {readyOrigin && canShare ? (
        <RelayPairing environmentId={environmentId} origin={readyOrigin} />
      ) : null}
      <RelayPorts
        key={readyOrigin}
        environmentId={environmentId}
        status={status}
        ready={Boolean(readyOrigin)}
        refresh={refresh}
      />
      {canUnlink ? (
        <Button
          label={gt`Unlink relay`}
          tone="text"
          loading={unlinking}
          onPress={() => {
            setUnlinking(true);
            void unlink({ environmentId, input: {} }).then((result) => {
              if (result._tag === "Success") refresh();
              else setUnlinking(false);
            });
          }}
        />
      ) : null}
    </>
  );
}

function Expiry({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (seconds: number) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  return (
    <View className="flex-row flex-wrap gap-2">
      {[3600, 86400].map((seconds) => (
        <Button
          key={seconds}
          size="compact"
          label={seconds === 3600 ? gt`1 hour` : gt`1 day`}
          onPress={() => onChange(seconds)}
          disabled={disabled}
          tone={value === seconds ? "primary" : "secondary"}
        />
      ))}
    </View>
  );
}

function RelayPairing({ environmentId, origin }: EnvironmentProps & { origin: string }) {
  const gt = useGT();
  const pair = useAtomCommand(authEnvironment.createPairingCredential);
  const [label, setLabel] = useState("");
  const [access, setAccess] = useState<"read-only" | "operate" | "full">("read-only");
  const [expiry, setExpiry] = useState(3600);
  const [pending, setPending] = useState(false);
  const [pairing, setPairing] = useState<{ url: string; expiresAt: number } | null>(null);
  const expired = useDeadlinePassed(pairing?.expiresAt ?? null);
  const scopes = AuthStandardClientScopes.filter(
    (scope) =>
      access === "full" ||
      (access === "read-only"
        ? scope.endsWith(":read")
        : !["access:write", "relay:write", "relay:configure"].includes(scope)),
  );
  const canDelegate = useAtomValue(environmentSession.sessionStateAtom(environmentId), (session) =>
    scopes.every((scope) => sessionHasScope(session, scope)),
  );
  const create = async () => {
    if (pending || !canDelegate) return;
    setPending(true);
    setPairing(null);
    const result = await pair({
      environmentId,
      input: { scopes, expiresInSeconds: expiry, ...(label.trim() ? { label: label.trim() } : {}) },
    });
    setPending(false);
    if (result._tag === "Success") {
      const url = new URL("/pair", origin);
      url.hash = new URLSearchParams([["token", result.value.credential]]).toString();
      setPairing({
        url: url.toString(),
        expiresAt: DateTime.toEpochMillis(result.value.expiresAt),
      });
    }
  };
  return (
    <View className="gap-3">
      <Text className="font-t3-medium">
        <T>Pair another device</T>
      </Text>
      <Text className="text-sm text-foreground-muted">
        <T>
          Choose Operate to run agents from your other device. Only grant it to a device you trust
          with commands and files on this host.
        </T>
      </Text>
      <TextInput
        accessibilityLabel={gt`Link label`}
        placeholder={gt`Link label`}
        value={label}
        editable={!pending}
        onChangeText={(text) => {
          setLabel(text);
          setPairing(null);
        }}
        className="rounded-xl border border-border p-3 text-foreground"
      />
      <View className="flex-row flex-wrap gap-2">
        {(["read-only", "operate", "full"] as const).map((level) => (
          <Button
            key={level}
            size="compact"
            disabled={pending}
            label={
              level === "read-only"
                ? gt`Read only`
                : level === "operate"
                  ? gt`Operate`
                  : gt`Full access`
            }
            tone={level === access ? "primary" : "secondary"}
            onPress={() => {
              setAccess(level);
              setPairing(null);
            }}
          />
        ))}
      </View>
      <Expiry
        value={expiry}
        disabled={pending}
        onChange={(seconds) => {
          setExpiry(seconds);
          setPairing(null);
        }}
      />
      {!canDelegate ? (
        <Text>
          <T>This connection cannot grant all the selected permissions.</T>
        </Text>
      ) : null}
      <Button
        label={gt`Create pairing link`}
        tone="primary"
        disabled={!canDelegate}
        loading={pending}
        onPress={() => void create()}
      />
      {pairing && canDelegate && !expired ? (
        <>
          <Text>
            <T>
              On the other device, open Add environment and scan this QR code or paste the private,
              one-time pairing link.
            </T>
          </Text>
          <View className="items-center">
            <PairingQr value={pairing.url} />
          </View>
          <Button
            label={gt`Share pairing link`}
            onPress={() => void Share.share({ message: pairing.url })}
          />
        </>
      ) : null}
    </View>
  );
}

function RelayPorts({
  environmentId,
  status,
  ready,
  refresh,
}: EnvironmentProps & {
  status: SelfRelayStatus;
  ready: boolean;
  refresh: () => void;
}) {
  const gt = useGT();
  const expose = useAtomCommand(serverEnvironment.relayExposePort);
  const unexpose = useAtomCommand(serverEnvironment.relayUnexposePort);
  const portLink = useAtomCommand(serverEnvironment.relayPortLink);
  const canExpose = useAtomValue(serverEnvironment.relayExposePort.permissionAtom(environmentId));
  const canUnexpose = useAtomValue(
    serverEnvironment.relayUnexposePort.permissionAtom(environmentId),
  );
  const canOpen = useAtomValue(serverEnvironment.relayPortLink.permissionAtom(environmentId));
  const [port, setPort] = useState("");
  const [expiry, setExpiry] = useState(3600);
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [portUrl, setPortUrl] = useState<string | null>(null);
  const valid = /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535;
  const publish = async (access: "private" | "link") => {
    if (pending || !ready || !canExpose || !valid) return;
    setPending(true);
    setPortUrl(null);
    const result = await expose({
      environmentId,
      input: { port: Number(port), access, expiresInSeconds: expiry },
    });
    if (result._tag === "Success") {
      if (access === "private") {
        const link = await portLink({ environmentId, input: { port: Number(port) } });
        if (link._tag === "Success") setPortUrl(link.value.url);
      } else setPortUrl(result.value.url);
      refresh();
    }
    setPending(false);
  };
  return (
    <>
      {ready && canExpose ? (
        !expanded ? (
          <Button label={gt`Expose a local port`} onPress={() => setExpanded(true)} />
        ) : (
          <View className="gap-3">
            <Text className="font-t3-medium">
              <T>Expose a local port</T>
            </Text>
            <TextInput
              keyboardType="number-pad"
              accessibilityLabel={gt`Local port`}
              placeholder="3000"
              value={port}
              editable={!pending}
              onChangeText={(text) => {
                setPort(text);
                setPortUrl(null);
              }}
              className="rounded-xl border border-border p-3 text-foreground"
            />
            <Expiry
              value={expiry}
              disabled={pending}
              onChange={(seconds) => {
                setExpiry(seconds);
                setPortUrl(null);
              }}
            />
            <View className="flex-row flex-wrap gap-2">
              {(["private", "link"] as const).map((mode) => (
                <Button
                  key={mode}
                  label={mode === "private" ? gt`Private` : gt`Anyone with link`}
                  disabled={pending || !valid}
                  onPress={() => void publish(mode)}
                />
              ))}
            </View>
            {portUrl ? (
              <>
                <Text selectable>{portUrl}</Text>
                <Button
                  label={gt`Share port link`}
                  onPress={() => void Share.share({ message: portUrl })}
                />
              </>
            ) : null}
          </View>
        )
      ) : null}
      {status.ports.map((entry) => (
        <View key={entry.port} className="gap-2">
          <Button
            label={entry.origin}
            disabled={!ready || !canOpen}
            onPress={() => {
              void portLink({ environmentId, input: { port: entry.port } }).then((result) => {
                if (result._tag === "Success") void Linking.openURL(result.value.url);
              });
            }}
          />
          <Button
            label={gt`Unexpose`}
            disabled={!canUnexpose}
            onPress={() => {
              void unexpose({ environmentId, input: { port: entry.port } }).then(() => {
                setPortUrl(null);
                refresh();
              });
            }}
          />
        </View>
      ))}
    </>
  );
}
