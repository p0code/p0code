import {
  AuthRelayConfigureScope,
  type BridgeActionInput,
  type BridgeConfigPatch,
  type BridgeStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentScope } from "../../state/session";
import { hostOf } from "../../state/t3Connect";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow } from "./settingsLayout";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

/** A folded row in the same shape as the rows around it: chevron, title, then its content. */
function DisclosureRow({
  title,
  summary,
  children,
}: {
  readonly title: ReactNode;
  readonly summary?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm hover:bg-muted/35 sm:px-4">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90"
        />
        <span className="font-medium text-foreground">{title}</span>
        {summary ? (
          <span className="ms-auto truncate text-xs text-muted-foreground">{summary}</span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="px-3 pt-1 pb-3 ps-9 text-xs text-muted-foreground sm:px-4 sm:ps-10">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function statusTitle(status: BridgeStatus, gt: ReturnType<typeof useGT>): string {
  if (!status.enabled) return gt`Off`;
  if (status.pendingSignIn) return gt`Waiting for approval`;
  if (!status.signedIn) return gt`Not signed in`;
  return status.account ? gt`Signed in as ${{ account: status.account }}` : gt`Signed in`;
}

function statusDescription(status: BridgeStatus, gt: ReturnType<typeof useGT>): ReactNode {
  if (status.error) {
    return (
      <span role="alert" className="text-destructive">
        {status.error}
      </span>
    );
  }
  if (!status.enabled) return gt`Turn on to reach this machine from app.t3.codes and the app.`;
  if (status.pendingSignIn) {
    return (
      <>
        {gt`Enter this code in the browser:`}{" "}
        <code className="font-mono text-foreground tracking-widest">
          {status.pendingSignIn.userCode}
        </code>
      </>
    );
  }
  if (!status.signedIn) return gt`Sign in with your T3 Code account to link this machine.`;
  if (!status.linked) return gt`Not linked`;
  if (status.tunnel === "starting") return gt`Linked · Starting tunnel…`;
  if (status.tunnel === "failed") return gt`Linked · Tunnel down`;
  return status.hostname ? gt`Linked · ${{ host: status.hostname }}` : gt`Linked`;
}

export function T3ConnectBridgePanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthRelayConfigureScope);
  const invoke = useAtomCommand(serverEnvironment.t3ConnectInvoke);
  const query = useEnvironmentQuery(
    canManage ? serverEnvironment.t3Connect({ environmentId, input: {} }) : null,
  );
  const status = query.data;
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<BridgeConfigPatch>({});

  const run = (input: BridgeActionInput) => {
    setBusy(true);
    return invoke({ environmentId, input }).finally(() => setBusy(false));
  };

  if (!status) return null;
  const config = { ...status.config, ...draft };
  const actions = status.pendingSignIn ? (
    <>
      <Button
        size="sm"
        variant="outline"
        render={<a href={status.pendingSignIn.verificationUrl} target="_blank" rel="noreferrer" />}
      >
        <T>Approve in browser</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void run({ action: "cancelSignIn" })}
      >
        <T>Cancel</T>
      </Button>
    </>
  ) : !status.signedIn ? (
    <Button size="sm" disabled={busy} onClick={() => void run({ action: "signIn" })}>
      <T>Sign in</T>
    </Button>
  ) : (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void run({ action: "signIn" })}
      >
        <T>Sign in again</T>
      </Button>
      {status.linked ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void run({ action: "unlink" })}
        >
          <T>Unlink</T>
        </Button>
      ) : (
        <Button size="sm" disabled={busy} onClick={() => void run({ action: "link" })}>
          <T>Link</T>
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void run({ action: "signOut" })}
      >
        <T>Sign out</T>
      </Button>
    </>
  );

  return (
    <FoldedSettingsSection
      id="t3-connect-bridge"
      title={gt`Unofficial T3 Connect bridge`}
      summary={statusTitle(status, gt)}
      control={
        <Switch
          aria-label={gt`Unofficial T3 Connect bridge`}
          checked={status.enabled}
          disabled={busy}
          onCheckedChange={(enabled) => void run({ action: "setEnabled", enabled })}
        />
      }
    >
      <SettingsRow
        role="status"
        title={statusTitle(status, gt)}
        description={statusDescription(status, gt)}
        control={
          status.enabled ? <div className="flex flex-wrap justify-end gap-2">{actions}</div> : null
        }
      />
      {status.enabled ? (
        <>
          <SettingsRow
            title={gt`Push notifications`}
            description={gt`Send agent activity to your phone through T3 Connect.`}
            control={
              <Switch
                aria-label={gt`Push notifications`}
                checked={status.config.pushNotifications}
                disabled={busy}
                onCheckedChange={(pushNotifications) =>
                  void run({ action: "setConfig", patch: { pushNotifications } })
                }
              />
            }
          />
          {status.linked ? (
            <SettingsRow
              title={gt`T3 Code web`}
              description={hostOf(status.config.hostedAppUrl)}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  render={<a href={status.config.hostedAppUrl} target="_blank" rel="noreferrer" />}
                >
                  <T>Open</T>
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </Button>
              }
            />
          ) : null}
        </>
      ) : null}
      <DisclosureRow title={gt`Privacy`} summary={gt`Not end-to-end encrypted`}>
        <T>
          This unofficial bridge is not end-to-end encrypted. Cloudflare terminates TLS, and T3’s
          relay sees connection details and notification titles.
        </T>
      </DisclosureRow>
      {status.enabled ? (
        <DisclosureRow title={gt`Service`} summary={hostOf(status.config.relayUrl)}>
          <form
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run({ action: "setConfig", patch: draft }).then((result) => {
                if (result._tag === "Success") setDraft({});
              });
            }}
          >
            <Input
              aria-label={gt`Relay URL`}
              value={config.relayUrl}
              onChange={(event) => setDraft({ ...draft, relayUrl: event.target.value })}
            />
            <Input
              aria-label={gt`Clerk publishable key`}
              value={config.clerkPublishableKey}
              onChange={(event) => setDraft({ ...draft, clerkPublishableKey: event.target.value })}
            />
            <Input
              aria-label={gt`Sign-in client ID`}
              value={config.cliOAuthClientId}
              onChange={(event) => setDraft({ ...draft, cliOAuthClientId: event.target.value })}
            />
            <Input
              aria-label={gt`Hosted app URL`}
              value={config.hostedAppUrl}
              onChange={(event) => setDraft({ ...draft, hostedAppUrl: event.target.value })}
            />
            <div className="flex justify-end">
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={busy || Object.keys(draft).length === 0}
              >
                <T>Save</T>
              </Button>
            </div>
          </form>
        </DisclosureRow>
      ) : null}
    </FoldedSettingsSection>
  );
}
