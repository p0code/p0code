import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DeployProviderSummary, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";

import { isWebUrl } from "../../browser/webUrl";
import { useStableCallback } from "../../hooks/useStableCallback";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironmentQuery, useEnvironmentQueryRefreshIfShown } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ProviderAccountRow } from "./ProviderSettingsControls";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

export function DeployCliSignIn({
  accountId,
  environmentId,
  onLinked,
  onActiveChange,
  provider,
}: {
  readonly accountId?: string;
  readonly environmentId: EnvironmentId;
  readonly onLinked?: (
    accountId: string,
    accountLabel?: string,
    warnings?: undefined,
    existing?: boolean,
  ) => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly provider: DeployProviderSummary;
}) {
  const gt = useGT();
  const refreshIfShown = useEnvironmentQueryRefreshIfShown();
  const pluginId = provider.pluginId;
  const canLogin = useAtomValue(
    deployEnvironment.cliLoginPermissions.permissionAtom(environmentId),
  );
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(deployEnvironment.link, { reportFailure: false });
  const canInstall = useAtomValue(deployEnvironment.cliInstall.permissionAtom(environmentId));
  const install = useAtomCommand(deployEnvironment.cliInstall, { reportFailure: false });
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const id = useId();
  const attempt = useRef(0);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const status = useEnvironmentQuery(
    canLink && attemptId === null
      ? deployEnvironment.cliStatus({
          environmentId,
          input: { pluginId, ...(accountId === undefined ? {} : { accountId }) },
        })
      : null,
  );
  const login = useEnvironmentQuery(
    attemptId === null
      ? null
      : deployEnvironment.cliLogin({
          environmentId,
          input: { pluginId, attemptId, ...(accountId === undefined ? {} : { accountId }) },
        }),
  );
  const { refresh: refreshOverview } = useEnvironmentQuery(
    deployEnvironment.overview({ environmentId, input: {} }),
  );
  const linked = login.data?.state === "linked" ? login.data : null;
  const active = attemptId !== null && !login.error && linked === null;
  const finish = useStableCallback(
    (accountId: string, accountLabel?: string, existing?: boolean) => {
      onActiveChange?.(false);
      onLinked?.(accountId, accountLabel, undefined, existing);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconcile the account list after the host's sign-in stream completes.
  useEffect(() => {
    if (linked === null) return;
    refreshOverview();
    refreshIfShown(
      deployEnvironment.overview({ environmentId, input: { includeOtherProfiles: true } }),
    );
    finish(linked.accountId, linked.accountLabel, linked.existing);
  }, [linked, finish, refreshOverview, refreshIfShown, environmentId]);

  const signIn = () => {
    setLinkFailed(false);
    setAttemptId(`${id}:${++attempt.current}`);
    onActiveChange?.(true);
  };

  const cancel = () => {
    setAttemptId(null);
    onActiveChange?.(false);
  };

  const linkSession = async (reconnect: boolean) => {
    setLinking(true);
    setLinkFailed(false);
    onActiveChange?.(true);
    const result = await link({
      environmentId,
      input: {
        pluginId,
        auth: "cli",
        ...(reconnect && accountId !== undefined ? { accountId } : {}),
      },
    });
    setLinking(false);
    if (result._tag === "Success" && result.value.result._tag === "linked") {
      finish(result.value.accountId, result.value.result.accountLabel, result.value.existing);
    } else {
      onActiveChange?.(false);
      setLinkFailed(true);
      status.refresh();
    }
  };

  const cli = pluginId === "vercel" ? "vercel" : "wrangler";

  const installCli = async () => {
    setInstalling(true);
    setInstallError(null);
    const result = await install({ environmentId, input: { pluginId } });
    setInstalling(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setInstallError(
        failure instanceof Error ? failure.message : gt`Could not install ${{ cli }}.`,
      );
    }
    status.refresh();
  };
  const detected = status.data;
  const authorizationUrl = login.data?.state === "waiting" ? login.data.authorizationUrl : null;
  const url = authorizationUrl && isWebUrl(authorizationUrl) ? authorizationUrl : null;

  if (linked) {
    return (
      <ProviderAccountRow
        description={
          linked.accountLabel
            ? gt`Signed in as ${{ account: linked.accountLabel }}`
            : gt`Signed in.`
        }
      />
    );
  }

  if (active) {
    return (
      <ProviderAccountRow
        description={url ? gt`Finish signing in in your browser.` : gt`Starting sign-in…`}
        control={
          <div className="flex flex-wrap gap-1.5">
            {url ? (
              <Button
                size="sm"
                variant="outline"
                render={<a href={url} target="_blank" rel="noreferrer" />}
              >
                <T>Open browser</T>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt`Cancel sign-in`}
              onClick={cancel}
            >
              <T>Cancel</T>
            </Button>
          </div>
        }
      >
        <div className="py-2">
          <Suspense
            fallback={
              <p className="text-xs text-muted-foreground">
                <T>Loading sign-in terminal…</T>
              </p>
            }
          >
            <ProviderAuthTerminal
              output={url ? `$ ${cli} login\r\n\r\n${url}\r\n` : `$ ${cli} login\r\n`}
            />
          </Suspense>
        </div>
      </ProviderAccountRow>
    );
  }

  const error =
    login.error ??
    (linkFailed ? gt`Could not link the CLI session. Check which account is signed in.` : null) ??
    installError;
  if (error && attemptId !== null) {
    return (
      <ProviderAccountRow
        description={<span role="alert">{error}</span>}
        control={
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost-muted" onClick={cancel}>
              <T>Back</T>
            </Button>
            <Button size="sm" variant="outline" disabled={!canLogin || !canLink} onClick={signIn}>
              <T>Retry sign-in</T>
            </Button>
          </div>
        }
      />
    );
  }

  const unavailable = status.error || detected?.state === "error" || detected?.state === "missing";
  const signedIn = detected?.state === "signed-in";
  const identityMismatch = accountId !== undefined && signedIn && detected.matchesAccount === false;
  const description = !canLink
    ? gt`This connection can view deploy accounts but cannot change them.`
    : installing
      ? gt`Installing ${{ cli }}…`
      : detected?.state === "missing"
        ? gt`${{ cli }} isn't installed on the deploy host.`
        : unavailable
          ? gt`Could not check the ${{ cli }} CLI on the deploy host.`
          : signedIn && identityMismatch
            ? gt`The ${{ cli }} CLI is signed in as ${{ account: detected.label }}, not the account linked here.`
            : signedIn
              ? gt`The ${{ cli }} CLI is signed in as ${{ account: detected.label }} on the deploy host.`
              : detected?.state === "signed-out"
                ? gt`Sign in on the deploy host.`
                : gt`Checking the ${{ cli }} CLI…`;

  return (
    <ProviderAccountRow
      description={<span role="status">{description}</span>}
      control={
        canLink ? (
          <div className="flex flex-wrap gap-1.5">
            {unavailable ? (
              <>
                {detected?.state === "error" ? (
                  <Button size="sm" disabled={!canLogin || installing || linking} onClick={signIn}>
                    {gt`Sign in`}
                  </Button>
                ) : null}
                {detected?.state === "missing" ? (
                  <Button
                    size="sm"
                    disabled={!canInstall || installing}
                    onClick={() => void installCli()}
                  >
                    {installing ? gt`Installing ${{ cli }}…` : gt`Install ${{ cli }}`}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={status.isPending || installing}
                  onClick={status.refresh}
                >
                  <T>Check again</T>
                </Button>
              </>
            ) : signedIn && identityMismatch ? (
              <>
                <Button
                  size="sm"
                  disabled={!canLogin || detected === null || linking}
                  onClick={signIn}
                >
                  {gt`Sign in to the linked account`}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={linking}
                  onClick={() => void linkSession(false)}
                >
                  {gt`Add as separate account`}
                </Button>
              </>
            ) : (
              <>
                {signedIn ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={linking}
                    onClick={() => void linkSession(true)}
                  >
                    {accountId ? gt`Reconnect with this account` : gt`Use this account`}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant={signedIn ? "ghost-muted" : "outline"}
                  disabled={!canLogin || detected === null || linking}
                  onClick={signIn}
                >
                  {signedIn ? (accountId ? gt`Sign in again` : gt`Change account`) : gt`Sign in`}
                </Button>
              </>
            )}
          </div>
        ) : undefined
      }
    >
      {(signedIn && detected.teamId) || error ? (
        <>
          {signedIn && detected.teamId ? (
            <p className="py-1 text-xs text-muted-foreground">
              {gt`Team: ${{ team: detected.teamId }}`}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="py-1 text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </>
      ) : null}
    </ProviderAccountRow>
  );
}
