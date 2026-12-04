import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, PLUGIN_SIGN_IN_ACTIONS, PluginSignInState } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

const decodeState = Schema.decodeUnknownOption(PluginSignInState);
const decodeResult = (result: { readonly _tag: string; readonly value?: unknown }) =>
  result._tag === "Success" ? Option.getOrNull(decodeState(result.value)) : null;

/**
 * Sign-in for any running plugin whose manifest sets `signIn`, through its sign-in actions. Key it
 * on the plugin's status line: a plugin reports a finished sign-in there, and remounting re-reads.
 */
export function PluginSignInPanel({
  environmentId,
  pluginId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.pluginsInvoke.permissionAtom(environmentId));
  const invoke = useAtomCommand(serverEnvironment.pluginsInvoke);
  const [state, setState] = useState<PluginSignInState | null>(null);
  const [busy, setBusy] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sign-in state lives in the plugin; the server pushes only its status line.
  useEffect(() => {
    void invoke({
      environmentId,
      input: { pluginId, action: PLUGIN_SIGN_IN_ACTIONS.status, input: {} },
    }).then((result) => setState((current) => decodeResult(result) ?? current));
  }, [environmentId, invoke, pluginId]);
  const run = (action: string) =>
    invoke({ environmentId, input: { pluginId, action, input: {} } }).then((result) =>
      setState((current) => decodeResult(result) ?? current),
    );
  const act = (action: string) => {
    setBusy(true);
    void run(action).finally(() => setBusy(false));
  };
  if (state === null) return null;
  const disabled = busy || !canManage;
  if (state._tag === "pending") {
    return (
      <SettingsRow
        role="status"
        title={gt("Waiting for approval")}
        description={
          <>
            {gt("Enter this code in the browser:")}{" "}
            <code className="font-mono tracking-widest text-foreground">{state.userCode}</code>
          </>
        }
        control={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              render={<a href={state.verificationUrl} target="_blank" rel="noreferrer" />}
            >
              <T>Approve in browser</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => act(PLUGIN_SIGN_IN_ACTIONS.signOut)}
            >
              <T>Cancel</T>
            </Button>
          </div>
        }
      />
    );
  }
  if (state._tag === "signedIn") {
    return (
      <SettingsRow
        role="status"
        title={
          state.account ? gt("Signed in as {account}", { account: state.account }) : gt("Signed in")
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => act(PLUGIN_SIGN_IN_ACTIONS.signOut)}
          >
            <T>Sign out</T>
          </Button>
        }
      />
    );
  }
  return (
    <SettingsRow
      role="status"
      title={gt("Not signed in")}
      description={
        state.message ? (
          <span role="alert" className="text-destructive">
            {state.message}
          </span>
        ) : undefined
      }
      control={
        <Button size="sm" disabled={disabled} onClick={() => act(PLUGIN_SIGN_IN_ACTIONS.start)}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}
