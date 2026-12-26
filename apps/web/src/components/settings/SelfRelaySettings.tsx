import { useEnvironmentScope } from "~/state/session";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useReducer, useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CircleCheckIcon, CircleDashedIcon, CircleXIcon } from "lucide-react";
import {
  initialRelayLinkFormState,
  parseRelaySetupInput,
  relayChecks,
  relayLinkFormReducer,
  relayLinkErrorMessage,
  relayWorking,
  type RelayCheck,
} from "./SelfRelaySettings.logic";
import { T, useGT, msg, useMessages } from "gt-react";
import { serverEnvironment } from "~/state/server";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { QRCodeSvg } from "../ui/qr-code";

const RELAY_URL_PLACEHOLDER = "https://relay.yourdomain.com";

function RelayCheckIcon({ state }: { state: RelayCheck["state"] }) {
  if (state === "ok") return <CircleCheckIcon aria-hidden className="size-4 text-success" />;
  if (state === "failed") return <CircleXIcon aria-hidden className="size-4 text-destructive" />;
  return <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />;
}

export function SelfRelaySettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const [relayUrl, setRelayUrl] = useState("");
  const status = useEnvironmentQuery(serverEnvironment.relayStatus({ environmentId, input: {} }));
  const canLink = useAtomValue(serverEnvironment.relayLink.permissionAtom(environmentId));
  const canUnlink = useAtomValue(serverEnvironment.relayUnlink.permissionAtom(environmentId));
  const canExpose = useAtomValue(serverEnvironment.relayExposePort.permissionAtom(environmentId));
  const canShare = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const link = useAtomCommand(serverEnvironment.relayLink, { reportFailure: false });
  const unlink = useAtomCommand(serverEnvironment.relayUnlink);
  const expose = useAtomCommand(serverEnvironment.relayExposePort);
  const unexpose = useAtomCommand(serverEnvironment.relayUnexposePort);
  const portLink = useAtomCommand(serverEnvironment.relayPortLink);
  const pair = useAtomCommand(authEnvironment.createPairingCredential);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [form, dispatch] = useReducer(relayLinkFormReducer, initialRelayLinkFormState);
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [expiry, setExpiry] = useState("3600");
  const [access, setAccess] = useState("read-only");
  const [port, setPort] = useState("");
  const [portAccess, setPortAccess] = useState<"private" | "link">("private");
  const [sharedUrl, setSharedUrl] = useState<string | null>(null);
  const busy = form.pending;
  const origin = status.data?.publicOrigin;
  const setup = parseRelaySetupInput(relayUrl);
  const canSubmit =
    canLink &&
    !busy &&
    Boolean(setup.relayUrl) &&
    Boolean(setup.token || (form.advanced ? token.trim() : username.trim() && password));
  const working = status.data && !status.error && relayWorking(status.data);
  const statusLabel = working ? gt`Relay tunnel working` : gt`Relay not ready`;
  const scopes = AuthStandardClientScopes.filter(
    (scope) =>
      access === "full" ||
      (access === "operate"
        ? !["access:write", "relay:write", "relay:configure"].includes(scope)
        : scope.endsWith(":read")),
  );
  const share = async () => {
    if (!origin) return;
    const result = await pair({
      environmentId,
      input: {
        scopes,
        expiresInSeconds: Number(expiry),
        ...(label.trim() ? { label: label.trim() } : {}),
      },
    });
    if (result._tag === "Success") {
      const url = new URL("/pair", origin);
      url.hash = `token=${encodeURIComponent(result.value.credential)}`;
      setSharedUrl(url.toString());
    }
  };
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
    const result = await link({ environmentId, input });
    if (result._tag === "Success") {
      dispatch({ type: "success" });
      status.refresh();
    } else {
      dispatch({
        type: "failure",
        error: relayLinkErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };
  return (
    <FoldedSettingsSection
      id="self-relay"
      title={gt`Self-hosted relay`}
      summary={status.data?.linked ? statusLabel : null}
    >
      <div className="space-y-4 px-3 py-3 sm:px-4">
        {!status.data?.linked && (
          <details className="space-y-2 text-sm">
            <summary className="cursor-pointer">
              <T>Set up a relay with Docker</T>
            </summary>
            <p>
              <T>
                Point the relay hostname and its wildcard DNS record at your public IP. Run this on
                the Docker server. For Nginx Proxy Manager, choose mode 2 (reverse proxy).
              </T>
            </p>
            <pre className="select-all whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">
              curl -fsSL https://raw.githubusercontent.com/p0code/p0code/main/docs/relay/install.sh
              | bash
            </pre>
            <p>
              <T>
                In Nginx Proxy Manager, add both names to one Proxy Host. Forward HTTP to the relay
                server on port 8080, enable WebSockets and attach a certificate covering both names.
                Keep that port private. Your proxy and relay can read traffic in this mode.
              </T>
            </p>
            <p>
              <T>
                Press Enter at the password prompt to generate one. Save it privately. Use the setup
                link the installer prints or run this to check routing and get a fresh link.
              </T>
            </p>
            <pre className="select-all whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">
              {
                "cd ~/p0code-relay && docker compose exec relay p0relay doctor && docker compose exec relay p0relay connect"
              }
            </pre>
          </details>
        )}
        {status.data?.caaRecords.length ? (
          <p className="text-sm text-muted-foreground">
            <T>
              Pin certificate issuance to this machine’s ACME account by adding these CAA records to
              your DNS. A DNS operator can remove the pin.
            </T>
          </p>
        ) : null}
        {status.data?.caaRecords.map((record) => (
          <pre key={record} className="overflow-x-auto whitespace-pre-wrap text-xs">
            {record}
          </pre>
        ))}
        {status.error ? <p role="alert">{status.error}</p> : null}
        {status.data?.linked ? (
          <div className="space-y-2 text-sm">
            <p role="status" className="font-medium">
              {statusLabel}
            </p>
            <ul className="space-y-1">
              {relayChecks(status.data, m).map((check) => (
                <li key={check.id} className="flex items-center gap-2">
                  <RelayCheckIcon state={check.state} />
                  <span className="break-all">{check.label}</span>
                </li>
              ))}
            </ul>
            {origin ? <p className="select-all break-all text-muted-foreground">{origin}</p> : null}
            {working && origin ? (
              <p className="text-muted-foreground">
                <T>Open this address from another network to verify public access.</T>
              </p>
            ) : null}
            {status.data.problem ? (
              <p role="alert" className="text-sm text-destructive">
                {status.data.problem}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={status.isPending}
                onClick={() => status.refresh()}
              >
                <T>Check again</T>
              </Button>
              <Button
                disabled={!canUnlink || busy}
                onClick={async () => {
                  await unlink({ environmentId, input: {} });
                  status.refresh();
                  setSharedUrl(null);
                }}
              >
                <T>Unlink relay</T>
              </Button>
            </div>
          </div>
        ) : (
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
          </div>
        )}
        {origin ? (
          <div className="space-y-3 border-t pt-3">
            <h3 className="text-sm font-medium">
              <T>Share agent access</T>
            </h3>
            <Input
              aria-label={gt`Link label`}
              placeholder={gt`Link label`}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <Select value={access} onValueChange={(value) => value && setAccess(value)}>
                <SelectTrigger aria-label={gt`Access level`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="read-only">
                    <T>Read-only</T>
                  </SelectItem>
                  <SelectItem value="operate">
                    <T>Operate</T>
                  </SelectItem>
                  <SelectItem value="full">
                    <T>Full access</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
              <Select value={expiry} onValueChange={(value) => value && setExpiry(value)}>
                <SelectTrigger aria-label={gt`Link expiry`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="3600">
                    <T>1 hour</T>
                  </SelectItem>
                  <SelectItem value="86400">
                    <T>1 day</T>
                  </SelectItem>
                  <SelectItem value="604800">
                    <T>7 days</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
              <Button disabled={!canShare} onClick={() => void share()}>
                <T>Create pairing link</T>
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>Scan with p0code mobile. Revoke the link or paired client in Sharing & access.</T>
            </p>
            <h3 className="text-sm font-medium">
              <T>Expose a local port</T>
            </h3>
            <div className="flex flex-wrap gap-2">
              <Input
                type="number"
                min={1}
                max={65535}
                aria-label={gt`Local port`}
                placeholder="3000"
                value={port}
                onChange={(event) => setPort(event.target.value)}
              />
              <Select
                value={portAccess}
                onValueChange={(value) => {
                  if (value === "private" || value === "link") setPortAccess(value);
                }}
              >
                <SelectTrigger aria-label={gt`Port access`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="private">
                    <T>Private</T>
                  </SelectItem>
                  <SelectItem value="link">
                    <T>Anyone with link</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
              <Button
                disabled={!canExpose || !port}
                onClick={async () => {
                  const result = await expose({
                    environmentId,
                    input: {
                      port: Number(port),
                      access: portAccess,
                      expiresInSeconds: Number(expiry),
                    },
                  });
                  if (result._tag === "Success") {
                    if (portAccess === "private") {
                      const link = await portLink({ environmentId, input: { port: Number(port) } });
                      if (link._tag === "Success") setSharedUrl(link.value.url);
                    } else setSharedUrl(result.value.url);
                    status.refresh();
                  }
                }}
              >
                <T>Expose port</T>
              </Button>
            </div>
            {status.data?.ports.map((entry) => (
              <div key={entry.port} className="flex flex-wrap items-center gap-2 text-sm">
                <span>
                  {entry.origin} · {entry.access}
                </span>
                <Button
                  onClick={async () => {
                    const result = await portLink({ environmentId, input: { port: entry.port } });
                    if (result._tag === "Success")
                      window.open(result.value.url, "_blank", "noopener,noreferrer");
                  }}
                >
                  <T>Open</T>
                </Button>
                <Button
                  disabled={!canUnlink}
                  onClick={async () => {
                    await unexpose({ environmentId, input: { port: entry.port } });
                    setSharedUrl(null);
                    status.refresh();
                  }}
                >
                  <T>Unexpose</T>
                </Button>
              </div>
            ))}
          </div>
        ) : null}
        {sharedUrl ? (
          <div className="space-y-3">
            <Input readOnly value={sharedUrl} aria-label={gt`Share link`} />
            <QRCodeSvg value={sharedUrl} size={180} title={gt`Share link QR code`} />
            <Button onClick={() => void navigator.clipboard.writeText(sharedUrl)}>
              <T>Copy link</T>
            </Button>
          </div>
        ) : null}
      </div>
    </FoldedSettingsSection>
  );
}
