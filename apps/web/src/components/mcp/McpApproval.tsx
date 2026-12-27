import {
  managedCapabilityDenial,
  managedRuntimeModeDenial,
} from "@t3tools/client-runtime/contract-labels";
import { isMcpApprovalFor } from "@t3tools/client-runtime/state/guest-share";
import {
  AuthAccessWriteScope,
  AuthMcpClientAccess,
  type EnvironmentId,
  mcpClientScopes,
  sessionGrantsScope,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { authEnvironment } from "~/state/auth";
import type { EnvironmentPresentation } from "~/state/environments";
import { useManagedPolicy } from "~/state/managedPolicy";
import { mintMcpApprovalCodeOn } from "~/state/peerPairingCode";
import { useEnvironmentScope, useEnvironmentSessionState } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Button } from "../ui/button";

/** Why each level cannot be granted on this environment; absent when it can. */
export function useGrantableLevels(environment: EnvironmentPresentation) {
  const environmentId = environment.environmentId;
  const session = useEnvironmentSessionState(environmentId).data;
  const canMint = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const policy = useManagedPolicy(environmentId);
  const gt = useGT();
  const messages = useMessages();
  // The server refuses codes for any level when its policy keeps remote clients out.
  const remoteDenial =
    managedCapabilityDenial(policy, "remoteClients", messages) ??
    (environment.serverConfig?.environment.capabilities.mcpApprovalCodes !== true
      ? gt`Update this environment to approve agent sign-ins with a code.`
      : undefined);
  return new Map(
    AuthMcpClientAccess.literals.flatMap((level) => {
      const reason =
        remoteDenial ??
        (!canMint
          ? gt`This device needs the Manage access permission on ${{ environment: environment.label }}.`
          : session === null ||
              !mcpClientScopes(level).every((scope) => sessionGrantsScope(session, scope))
            ? gt`This device cannot grant this on ${{ environment: environment.label }}.`
            : level === "read-only"
              ? undefined
              : managedRuntimeModeDenial(policy, level, messages));
      return reason === undefined ? [] : [[level, reason] as const];
    }),
  );
}

/** "Get code" mints on click; the code is never copied or sent anywhere by itself. */
export function ApprovalCode({
  environmentId,
  name,
  access,
  children,
}: {
  readonly children?: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly access: AuthMcpClientAccess;
}) {
  const revoke = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const [code, setCode] = useState<{
    readonly id: string;
    readonly credential: string;
    readonly expiresAt: number;
  } | null>(null);
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNowSecond();
  const live = code !== null && now < code.expiresAt;
  const cancel = async () => {
    if (!code || pending) return;
    setPending(true);
    const result = await revoke({ environmentId, input: { id: code.id } });
    setPending(false);
    if (result._tag === "Success") {
      setCode(null);
      setError(
        result.value.revoked
          ? null
          : gt`This code is no longer active. Check signed-in agents in Sharing & access.`,
      );
    } else {
      setError(gt`Could not cancel this code. Try again.`);
    }
  };
  const mint = async () => {
    if (pending || live) return;
    if (
      access === "full-access" &&
      !(await requestConfirmDialog(
        gt`Allow an agent to run commands and edit files without asking across ${{ environment: name }}?`,
        { initialFocus: "cancel" },
      ))
    )
      return;
    setPending(true);
    setError(null);
    const result = await mintMcpApprovalCodeOn(environmentId, access);
    if (Result.isSuccess(result) && !isMcpApprovalFor(result.success, access)) {
      const revoked = await revoke({ environmentId, input: { id: result.success.id } });
      setPending(false);
      setError(
        revoked._tag === "Success" && revoked.value.revoked
          ? gt`The server returned a different kind of code, so it was cancelled.`
          : gt`The server returned a different kind of code. Revoke it in Sharing & access.`,
      );
      return;
    }
    setPending(false);
    if (Result.isSuccess(result)) {
      setCode({
        id: result.success.id,
        credential: result.success.credential,
        expiresAt: result.success.expiresAt.epochMilliseconds,
      });
    } else {
      setError(gt`Could not get a code from ${{ environment: name }}. Try again.`);
    }
  };
  const left = code === null ? 0 : Math.max(0, Math.floor((code.expiresAt - now) / 1000));
  return (
    <div className="space-y-2">
      {!live && !pending ? children : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm">
          <T>
            Code to approve{" "}
            <span className="font-medium">
              <Var>{m(accessConfig[access].label)}</Var>
            </span>
          </T>
        </span>
        {live ? (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void cancel()}>
            <T>Cancel code</T>
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void mint()}>
            {pending ? gt`Getting code…` : code === null ? gt`Get code` : gt`New code`}
          </Button>
        )}
      </div>
      {code !== null ? (
        live ? (
          <>
            <CopyRow label={gt({ context: "approval code" })`Code`} value={code.credential} />
            <p className="text-xs text-muted-foreground">
              {gt`Expires ${{ time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` }} · one use`}{" "}
              <T>Closing this dialog leaves the code active.</T>
            </p>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>The code expired.</T>
          </p>
        )
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function CopyRow({ label, value }: { readonly label: string; readonly value: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: namedClipboardTarget(label),
  });
  const gt = useGT();
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2">
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-sm">{value}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Copy ${{ label }}`}
        onClick={() => copyToClipboard(value, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
