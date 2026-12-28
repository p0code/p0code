import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { type ReactNode, useReducer, useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CircleCheckIcon, CircleDashedIcon, CircleXIcon, ExternalLinkIcon } from "lucide-react";
import {
  initialRelayLinkFormState,
  parseRelaySetupInput,
  relayChecks,
  relayLinkFormReducer,
  relayLinkErrorMessage,
  relayRemedy,
  relayTlsMode,
  relayWorking,
  type RelayCheck,
} from "./SelfRelaySettings.logic";
import { T, useGT, msg, useMessages } from "gt-react";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { RelayPortsSettings } from "./RelayPortsSettings";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";

const RELAY_URL_PLACEHOLDER = "https://relay.yourdomain.com";

function RelayCheckIcon({ state }: { state: RelayCheck["state"] }) {
  if (state === "ok") return <CircleCheckIcon aria-hidden className="size-4 text-success" />;
  if (state === "failed") return <CircleXIcon aria-hidden className="size-4 text-destructive" />;
  return <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />;
}

function RelayDetail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-x-3 sm:flex-row">
      <dt className="w-32 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

export function SelfRelaySettings({
  environmentId,
  showPorts = true,
}: {
  environmentId: EnvironmentId;
  showPorts?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const machine = useEnvironment(environmentId)?.label;
  const query = useEnvironmentQuery(serverEnvironment.relayStatus({ environmentId, input: {} }));
  const setPairing = useAtomCommand(serverEnvironment.relaySetAccountPairing, {
    reportFailure: false,
  });
  const canSetPairing = useAtomValue(
    serverEnvironment.relaySetAccountPairing.permissionAtom(environmentId),
  );
  const [changingPairing, setChangingPairing] = useState(false);
  const [pairingFailed, setPairingFailed] = useState(false);
  const canLink = useAtomValue(serverEnvironment.relayLink.permissionAtom(environmentId));
  const canUnlink = useAtomValue(serverEnvironment.relayUnlink.permissionAtom(environmentId));
  const unlink = useAtomCommand(serverEnvironment.relayUnlink);
  const [unlinking, setUnlinking] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const status = query.data;
  const linked = status?.linked === true;
  const working = status !== null && !query.error && relayWorking(status);
  const statusLabel = working ? gt`Relay tunnel working` : gt`Relay not ready`;
  const tlsMode = status ? relayTlsMode(status) : null;
  const failed = status !== null && (status.problem !== null || status.certificate === "error");
  const remedy = status && failed ? relayRemedy(status, m) : null;
  return (
    <>
      <FoldedSettingsSection
        id="self-relay"
        title={gt`Self-hosted relay`}
        summary={linked ? statusLabel : null}
      >
        <div className="space-y-4 px-3 py-3 sm:px-4">
          {query.error ? (
            <p role="alert" className="text-sm text-destructive">
              {query.error}
            </p>
          ) : null}
          {linked ? (
            <div className="space-y-3 text-sm">
              <p role="status" className="font-medium">
                {statusLabel}
              </p>
              <dl className="space-y-1">
                {machine ? <RelayDetail label={gt`Machine`}>{machine}</RelayDetail> : null}
                {status.publicOrigin ? (
                  <RelayDetail label={gt`Public address`}>
                    <span className="select-all break-all">{status.publicOrigin}</span>
                  </RelayDetail>
                ) : null}
                {tlsMode ? (
                  <RelayDetail label={gt`Encryption`}>
                    {tlsMode === "proxy"
                      ? gt`Reverse proxy. HTTPS ends at the relay’s proxy, so the relay can read traffic.`
                      : gt`End to end. HTTPS ends on this machine, so the relay only passes encrypted traffic.`}
                  </RelayDetail>
                ) : null}
              </dl>
              <ul className="space-y-1">
                {relayChecks(status, m).map((check) => (
                  <li key={check.id} className="flex items-center gap-2">
                    <RelayCheckIcon state={check.state} />
                    <span className="break-all">{check.label}</span>
                  </li>
                ))}
              </ul>
              {!relinking ? (
                <div className="space-y-1 border-t pt-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium">
                      <T>Allow account pairing</T>
                    </span>
                    <Switch
                      aria-label={gt`Allow account pairing`}
                      checked={status.accountPairingEnabled === true}
                      disabled={!canSetPairing || !status.accountName || changingPairing}
                      onCheckedChange={async (enabled) => {
                        const { relayUrl, slug, accountName } = status;
                        if (!relayUrl || !slug || !accountName) return;
                        setChangingPairing(true);
                        setPairingFailed(false);
                        const result = await setPairing({
                          environmentId,
                          input: { relayUrl, slug, accountName, enabled },
                        });
                        setPairingFailed(result._tag === "Failure");
                        setChangingPairing(false);
                        query.refresh();
                      }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground break-words">
                    {!canSetPairing
                      ? gt`Only a session with permission to configure the relay can change this setting.`
                      : status.accountName
                        ? gt`Only enable this on a trusted relay. The relay operator and anyone with access to ${status.accountName} or its devices can connect and run commands without a code. Changing this reconnects the relay. Existing sessions stay signed in.`
                        : !status.connected || status.tlsModeChanged
                          ? gt`Reconnect the relay to check account pairing.`
                          : gt`The relay didn’t report a pairing account. Update the relay and p0code, then check that this machine is linked to an account.`}
                  </p>
                  {pairingFailed ? (
                    <p role="alert" className="text-destructive">
                      <T>Could not change account pairing. Refresh and try again.</T>
                    </p>
                  ) : null}
                </div>
              ) : null}
              {failed ? (
                <div role="alert" className="space-y-1">
                  <p className="break-words text-destructive">
                    {status.problem ?? gt`The certificate request failed without a reason.`}
                  </p>
                  {remedy ? <p>{remedy}</p> : null}
                </div>
              ) : null}
              {working && status.publicOrigin ? (
                <p className="text-muted-foreground">
                  <T>Open this address from another network to verify public access.</T>
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={query.isPending}
                  onClick={() => query.refresh()}
                >
                  <T>Check again</T>
                </Button>
                {failed && !relinking ? (
                  <Button variant="outline" disabled={!canLink} onClick={() => setRelinking(true)}>
                    <T>Link again</T>
                  </Button>
                ) : null}
                <Button
                  variant="destructive-outline"
                  disabled={!canUnlink || unlinking}
                  onClick={async () => {
                    setUnlinking(true);
                    await unlink({ environmentId, input: {} });
                    setUnlinking(false);
                    setRelinking(false);
                    query.refresh();
                  }}
                >
                  <T>Unlink relay</T>
                </Button>
              </div>
              {tlsMode === "end-to-end" &&
              status.certificate === "ready" &&
              status.caaRecords.length > 0 ? (
                <details>
                  <summary className="cursor-pointer text-muted-foreground">
                    <T>Certificate pinning (optional)</T>
                  </summary>
                  <div className="mt-2 space-y-2">
                    <p className="text-muted-foreground">
                      <T>
                        Pin certificate issuance to this machine’s ACME account by adding these CAA
                        records to your DNS. A DNS operator can remove the pin.
                      </T>
                    </p>
                    {status.caaRecords.map((record) => (
                      <pre key={record} className="overflow-x-auto whitespace-pre-wrap text-xs">
                        {record}
                      </pre>
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          ) : (
            <a
              className="inline-flex items-center gap-1.5 text-sm text-primary underline-offset-4 hover:underline"
              href="https://github.com/p0code/p0code/blob/main/docs/operations/02_relay-setup.md#quick-start"
              target="_blank"
              rel="noopener noreferrer"
            >
              <T>Relay setup guide on GitHub</T>
              <ExternalLinkIcon aria-hidden className="size-3.5" />
            </a>
          )}
          {!linked || relinking ? (
            <RelayLinkForm
              key={linked ? "relink" : "link"}
              environmentId={environmentId}
              canLink={canLink}
              initialRelayUrl={status?.relayUrl ?? ""}
              initialPairing={linked ? status?.accountPairingEnabled === true : true}
              onLinked={() => {
                setRelinking(false);
                query.refresh();
              }}
              onCancel={linked ? () => setRelinking(false) : undefined}
            />
          ) : null}
        </div>
      </FoldedSettingsSection>
      {showPorts && status && status.ports.length > 0 ? (
        <RelayPortsSettings
          environmentId={environmentId}
          ports={status.ports}
          onChanged={() => query.refresh()}
        />
      ) : null}
    </>
  );
}

function RelayLinkForm({
  environmentId,
  canLink,
  initialRelayUrl,
  initialPairing,
  onLinked,
  onCancel,
}: {
  environmentId: EnvironmentId;
  canLink: boolean;
  initialRelayUrl: string;
  initialPairing: boolean;
  onLinked: () => void;
  /** Set when replacing a link, which stays as it is until the new one succeeds. */
  onCancel: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const link = useAtomCommand(serverEnvironment.relayLink, { reportFailure: false });
  const [relayUrl, setRelayUrl] = useState(initialRelayUrl);
  const [allowAccountPairing, setAllowAccountPairing] = useState(initialPairing);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [form, dispatch] = useReducer(relayLinkFormReducer, initialRelayLinkFormState);
  const busy = form.pending;
  const setup = parseRelaySetupInput(relayUrl);
  const canSubmit =
    canLink &&
    !busy &&
    Boolean(setup.relayUrl) &&
    Boolean(setup.token || (form.advanced ? token.trim() : username.trim() && password));
  const linkRelay = async () => {
    if (!canSubmit) return;
    dispatch({ type: "start" });
    const input = setup.token
      ? { relayUrl: setup.relayUrl, token: setup.token }
      : form.advanced
        ? { relayUrl: setup.relayUrl, token: token.trim() }
        : { relayUrl: setup.relayUrl, username, password };
    setRelayUrl(setup.relayUrl);
    setPassword("");
    setToken("");
    const result = await link({ environmentId, input: { ...input, allowAccountPairing } });
    if (result._tag === "Success") {
      dispatch({ type: "success" });
      onLinked();
    } else {
      dispatch({
        type: "failure",
        error: relayLinkErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {m(
          msg(
            "Paste the one-time link from p0relay connect, or enter a relay address and sign in. Only use a relay you trust. Your password or setup token is used once and never saved.",
          ),
        )}
      </p>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void linkRelay();
        }}
      >
        <label className="block space-y-1 text-sm">
          <span>{m(msg("Relay URL or setup link"))}</span>
          <Input
            type={relayUrl.includes("#") || relayUrl.includes("?") ? "password" : "text"}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={RELAY_URL_PLACEHOLDER}
            value={relayUrl}
            disabled={busy}
            onChange={(event) => {
              setRelayUrl(event.target.value);
              setPassword("");
              setToken("");
            }}
          />
        </label>
        {relayUrl.trim() && !setup.relayUrl ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Enter a relay hostname, HTTPS address or complete setup link.</T>
          </p>
        ) : null}
        {setup.token ? (
          <p role="status" className="text-xs text-muted-foreground">
            {gt`Setup link for ${{ origin: setup.relayUrl }}. It works once, so no password is needed.`}
          </p>
        ) : !form.advanced ? (
          <>
            <label className="block space-y-1 text-sm">
              <span>{m(msg("Username"))}</span>
              <Input
                autoComplete="username"
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label className="block space-y-1 text-sm">
              <span>{m(msg("Password"))}</span>
              <Input
                type="password"
                autoComplete="current-password"
                value={password}
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
          </>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {m(msg("Use an enrollment token for agents, CI, or automated setup."))}
            </p>
            <label className="block space-y-1 text-sm">
              <span>{m(msg("Enrollment token"))}</span>
              <Input
                type="password"
                autoComplete="off"
                value={token}
                disabled={busy}
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
          </>
        )}
        <div className="space-y-1">
          <label className="flex items-center justify-between gap-3 text-sm font-medium">
            <T>Allow account pairing</T>
            <Switch
              aria-label={gt`Allow account pairing`}
              disabled={busy || !canLink}
              checked={allowAccountPairing}
              onCheckedChange={setAllowAccountPairing}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            <T>
              If linked to an account, the relay operator and devices on that account can connect
              and run commands without a code.
            </T>
          </p>
        </div>
        {form.error ? (
          <p role="alert" className="text-sm text-destructive">
            {form.error}
          </p>
        ) : null}
        <Button type="submit" disabled={!canSubmit}>
          {busy
            ? m(msg("Linking…"))
            : setup.token || form.advanced
              ? m(msg("Link relay"))
              : m(msg("Sign in and link"))}
        </Button>
      </form>
      {!setup.token && (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={form.advanced}
          disabled={busy}
          onClick={() => {
            setPassword("");
            setToken("");
            dispatch({ type: "toggle" });
          }}
        >
          {m(msg("Advanced"))}
        </Button>
      )}
      {onCancel ? (
        <>
          <p className="text-xs text-muted-foreground">
            <T>Linking again stops sharing the ports you share through this relay.</T>
          </p>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        </>
      ) : null}
    </div>
  );
}
