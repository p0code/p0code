import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { TOKSCALE_SHOP_ID } from "./pluginPanels";

// The shop bundle runs on the server. Only decode the action fields this panel uses.
const Status = Schema.Struct({
  signedIn: Schema.Boolean,
  account: Schema.NullOr(Schema.String),
  pendingSignIn: Schema.NullOr(Schema.Struct({ userCode: Schema.String })),
  config: Schema.Struct({
    apiUrl: Schema.String,
    autoPublish: Schema.Boolean,
    schedule: Schema.Literals(["daily", "hourly"]),
  }),
  lastRun: Schema.NullOr(
    Schema.Struct({ at: Schema.String, message: Schema.NullOr(Schema.String) }),
  ),
  error: Schema.NullOr(Schema.String),
});
const Preview = Schema.Struct({
  endpoint: Schema.String,
  days: Schema.Array(Schema.Struct({ published: Schema.Boolean })),
  skipped: Schema.Array(Schema.Struct({ provider: Schema.String, model: Schema.String })),
  body: Schema.NullOr(Schema.String),
});
const decodeStatus = Schema.decodeUnknownOption(Status);
const decodePreview = Schema.decodeUnknownOption(Preview);
const decodePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      summary: Schema.Struct({ totalTokens: Schema.Number, totalCost: Schema.Number }),
    }),
  ),
);
const ORIGIN = "https://tokscale.ai";

type Action = "status" | "signIn" | "signOut" | "preview" | "setConfig" | "publishNow";

export function TokscalePanel({
  environmentId,
  message,
  cliEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: string | null;
  readonly cliEnabled: boolean;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.pluginsInvoke.permissionAtom(environmentId));
  const invoke = useAtomCommand(serverEnvironment.pluginsInvoke);
  const [status, setStatus] = useState<typeof Status.Type | null>(null);
  const [preview, setPreview] = useState<typeof Preview.Type | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingRead = useRef<AbortController | null>(null);

  const run = async (action: Action, input: { autoPublish?: boolean; schedule?: string } = {}) => {
    if (!canManage || busy) return;
    pendingRead.current?.abort();
    setBusy(action);
    setError(null);
    if (action === "preview" || action === "signOut" || action === "publishNow") setPreview(null);
    const result = await invoke({
      environmentId,
      input: { pluginId: TOKSCALE_SHOP_ID, action, input },
    });
    setBusy(null);
    if (result._tag !== "Success") {
      setError(
        gt`Could not finish the Tokscale request. Check this machine’s connection and try again.`,
      );
      return;
    }
    if (action === "preview") {
      const next = Option.getOrNull(decodePreview(result.value));
      if (next?.endpoint === ORIGIN + "/api/submit") {
        setPreview(next);
        return;
      }
    } else {
      const next = Option.getOrNull(decodeStatus(result.value));
      if (next) {
        setStatus(next);
        return;
      }
    }
    setError(gt`Unexpected Tokscale response. Check for a plugin update in the Shop.`);
  };

  const requestStatus = useEffectEvent((signal: AbortSignal) => {
    if (busy) return null;
    return invoke(
      { environmentId, input: { pluginId: TOKSCALE_SHOP_ID, action: "status", input: {} } },
      { signal },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server pushes only a status line when device approval or a scheduled run finishes.
  useEffect(() => {
    if (!canManage) return;
    const controller = new AbortController();
    pendingRead.current = controller;
    void requestStatus(controller.signal)?.then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag !== "Success") {
        setError(
          message
            ? gt`Could not refresh Tokscale. Last report from this machine: ${{ message }}`
            : gt`Could not read Tokscale status. Check this machine’s connection and try again.`,
        );
        return;
      }
      const next = Option.getOrNull(decodeStatus(result.value));
      setStatus(next);
      setError(
        next ? null : gt`Unexpected Tokscale response. Check for a plugin update in the Shop.`,
      );
    });
    return () => controller.abort();
  }, [message, canManage, gt]);

  if (!canManage)
    return (
      <p>
        <T>Managing plugins requires owner access on this environment.</T>
      </p>
    );
  const disabled = busy !== null;
  const changed = preview?.days.filter((day) => !day.published).length ?? 0;
  const automatic = status?.config.autoPublish ?? false;
  const summary = preview?.body ? Option.getOrNull(decodePayload(preview.body))?.summary : null;

  return (
    <div className="space-y-3 text-sm" aria-busy={disabled}>
      <p className="text-muted-foreground">
        <T>
          Tokscale makes usage public. Preview the last 30 days on this machine before publishing.
          Running the Tokscale CLI too can count usage twice.
        </T>
      </p>
      {cliEnabled ? (
        <p role="alert" className="text-warning">
          <T>Turn off the Tokscale CLI plugin before publishing here.</T>
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          {error}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void run("status")}
          >
            <T>Refresh</T>
          </Button>
        </div>
      ) : null}
      {!status ? (
        error ? null : (
          <p role="status">
            <T>Loading…</T>
          </p>
        )
      ) : status.config.apiUrl !== ORIGIN ? (
        <div className="space-y-2">
          <p role="alert">
            <T>This plugin uses a custom server. Only tokscale.ai is supported here.</T>
          </p>
          {status.signedIn || status.pendingSignIn ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void run("signOut")}
            >
              <T>Sign out</T>
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {status.pendingSignIn ? (
              <>
                <span>
                  <T>
                    Enter code{" "}
                    <code className="select-text font-mono">
                      <Var>{status.pendingSignIn.userCode}</Var>
                    </code>{" "}
                    on Tokscale.
                  </T>
                </span>
                <Button
                  size="sm"
                  render={<a target="_blank" rel="noreferrer" href="https://tokscale.ai/device" />}
                >
                  <T>Approve in browser</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void run("status")}
                >
                  <T>Check sign-in</T>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => void run("signOut")}
                >
                  <T>Cancel</T>
                </Button>
              </>
            ) : status.signedIn ? (
              <>
                <span>
                  {status.account ? gt`Signed in as ${{ account: status.account }}` : gt`Signed in`}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void run("signOut")}
                >
                  <T>Sign out</T>
                </Button>
              </>
            ) : (
              <Button size="sm" disabled={disabled} onClick={() => void run("signIn")}>
                <T>Sign in to Tokscale</T>
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void run("preview")}
            >
              {busy === "preview" ? gt`Checking…` : gt`Preview usage`}
            </Button>
          </div>
          {status.error && status.error !== message ? (
            <p role="alert" className="text-destructive">
              {status.error}
            </p>
          ) : null}
          {preview ? (
            <div className="space-y-1.5">
              {summary ? (
                <p role="status" className="font-medium tabular-nums">
                  {gt`${{ count: summary.totalTokens.toLocaleString() }} tokens`} ·{" "}
                  {summary.totalCost.toLocaleString(undefined, {
                    style: "currency",
                    currency: "USD",
                  })}
                </p>
              ) : null}
              {preview.body ? (
                <details>
                  <summary className="cursor-pointer">{gt`View data for ${{ changed }} of ${{ total: preview.days.length }} days with usage`}</summary>
                  <pre className="mt-2 max-h-52 overflow-auto rounded-md bg-background p-2 font-mono text-xs select-text">
                    {preview.body}
                  </pre>
                </details>
              ) : (
                <p role="status">
                  {preview.days.length
                    ? gt`No changes to publish.`
                    : gt`No supported usage in the last 30 days.`}
                </p>
              )}
              {preview.skipped.length ? (
                <p className="text-xs text-muted-foreground">
                  <T>Skipped unsupported or empty models</T> ·{" "}
                  {preview.skipped
                    .map(({ provider, model }) => `${provider} / ${model}`)
                    .join(", ")}
                </p>
              ) : null}
            </div>
          ) : null}
          {status.signedIn ? (
            <div className="space-y-2 border-t border-border/50 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2">
                  <Switch
                    checked={automatic}
                    disabled={disabled || (!automatic && (!preview || cliEnabled))}
                    onCheckedChange={(autoPublish) => void run("setConfig", { autoPublish })}
                  />
                  <T>Publish automatically</T>
                </label>
                <ToggleGroup
                  aria-label={gt`Publish frequency`}
                  variant="segmented"
                  value={[status.config.schedule]}
                  disabled={disabled || cliEnabled}
                  onValueChange={([schedule]) => {
                    if (schedule && schedule !== status.config.schedule)
                      void run("setConfig", { schedule });
                  }}
                >
                  <Toggle value="daily">
                    <T>Daily</T>
                  </Toggle>
                  <Toggle value="hourly">
                    <T>Hourly</T>
                  </Toggle>
                </ToggleGroup>
              </div>
              {!automatic && !preview && !cliEnabled ? (
                <p className="text-xs text-muted-foreground">
                  <T>Preview usage to unlock publishing.</T>
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={disabled || cliEnabled || !preview?.body}
                  onClick={() => void run("publishNow")}
                >
                  {busy === "publishNow" ? gt`Publishing…` : gt`Publish now`}
                </Button>
                {status.lastRun ? (
                  <span role="status" className="text-xs text-muted-foreground">
                    {status.lastRun.message} · {new Date(status.lastRun.at).toLocaleString()}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
