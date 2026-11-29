import {
  AuthRelayConfigureScope,
  type BridgeActionInput,
  type BridgeConfigPatch,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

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
  return (
    <SettingsSection
      title={gt("Unofficial T3 Connect bridge")}
      titleAction={
        <Switch
          aria-label={gt("Unofficial T3 Connect bridge")}
          checked={status.enabled}
          disabled={busy}
          onCheckedChange={(enabled) => void run({ action: "setEnabled", enabled })}
        />
      }
    >
      <div className="space-y-3 px-3 py-3 text-sm sm:px-4">
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            <T>Privacy</T>
          </summary>
          <p className="text-muted-foreground">
            <T>
              This unofficial bridge is not end-to-end encrypted. Cloudflare terminates TLS, and
              T3’s relay sees connection details and notification titles.
            </T>
          </p>
        </details>
        {status.error ? (
          <p role="alert" className="text-destructive">
            {status.error}
          </p>
        ) : (
          <p role="status" className="text-muted-foreground">
            {!status.enabled
              ? gt("Off")
              : status.tunnel === "starting"
                ? gt("Starting…")
                : (status.hostname ??
                  (status.linked
                    ? gt("Linked")
                    : status.signedIn
                      ? gt("Signed in")
                      : gt("Not signed in")))}
          </p>
        )}
        {status.enabled ? (
          <>
            {status.pendingSignIn ? (
              <div className="flex flex-wrap items-center gap-3">
                <code className="text-lg tracking-widest">{status.pendingSignIn.userCode}</code>
                <Button
                  render={
                    <a
                      href={status.pendingSignIn.verificationUrl}
                      target="_blank"
                      rel="noreferrer"
                    />
                  }
                >
                  <T>Approve in browser</T>
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run({ action: "signOut" })}
                >
                  <T>Cancel</T>
                </Button>
              </div>
            ) : !status.signedIn ? (
              <Button disabled={busy} onClick={() => void run({ action: "signIn" })}>
                <T>Sign in to T3 Connect</T>
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto truncate">{status.account ?? gt("Signed in")}</span>
                {status.linked ? (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run({ action: "unlink" })}
                  >
                    <T>Unlink</T>
                  </Button>
                ) : (
                  <Button disabled={busy} onClick={() => void run({ action: "link" })}>
                    <T>Link</T>
                  </Button>
                )}
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run({ action: "signOut" })}
                >
                  <T>Sign out</T>
                </Button>
              </div>
            )}
            <label className="flex items-center justify-between gap-3">
              <T>Push notifications</T>
              <Switch
                checked={status.config.pushNotifications}
                disabled={busy}
                onCheckedChange={(pushNotifications) =>
                  void run({ action: "setConfig", patch: { pushNotifications } })
                }
              />
            </label>
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                <T>Service</T>
              </summary>
              <form
                className="mt-2 grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run({ action: "setConfig", patch: draft }).then((result) => {
                    if (result._tag === "Success") setDraft({});
                  });
                }}
              >
                <Input
                  aria-label={gt("Relay URL")}
                  value={config.relayUrl}
                  onChange={(event) => setDraft({ ...draft, relayUrl: event.target.value })}
                />
                <Input
                  aria-label={gt("Clerk publishable key")}
                  value={config.clerkPublishableKey}
                  onChange={(event) =>
                    setDraft({ ...draft, clerkPublishableKey: event.target.value })
                  }
                />
                <Input
                  aria-label={gt("Sign-in client ID")}
                  value={config.cliOAuthClientId}
                  onChange={(event) => setDraft({ ...draft, cliOAuthClientId: event.target.value })}
                />
                <Input
                  aria-label={gt("Hosted app URL")}
                  value={config.hostedAppUrl}
                  onChange={(event) => setDraft({ ...draft, hostedAppUrl: event.target.value })}
                />
                <Button
                  type="submit"
                  variant="outline"
                  disabled={busy || Object.keys(draft).length === 0}
                >
                  <T>Save</T>
                </Button>
              </form>
            </details>
            {status.linked ? (
              <Button
                variant="link"
                render={<a href={config.hostedAppUrl} target="_blank" rel="noreferrer" />}
              >
                <T>Open T3 Code web</T>
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </SettingsSection>
  );
}
