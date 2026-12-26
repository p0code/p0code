import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  SkillManagerInput,
  SkillManagerItem,
  SkillManagerResult,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, useEffect, useEffectEvent, useId } from "react";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatEnvironmentQueryError } from "../../state/query";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsSection } from "./settingsLayout";

type Props = { environmentId: EnvironmentId; updateLabel?: string };
export function SkillManager(props: Props) {
  const allowed = useAtomValue(serverEnvironment.skillManager.permissionAtom(props.environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.sharedSkills === true,
  );
  return allowed && supported ? <SkillPanel key={props.environmentId} {...props} /> : null;
}
function SkillPanel({ environmentId, updateLabel }: Props) {
  const gt = useGT(),
    m = useMessages();
  const packageHintId = useId();
  const run = useAtomCommand(serverEnvironment.skillManager, { reportFailure: false });
  const [source, setSource] = useState("");
  const [result, setResult] = useState<SkillManagerResult>();
  const [selected, setSelected] = useState<SkillManagerItem[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(Boolean(updateLabel));
  const submit = async (input: SkillManagerInput) => {
    for (const action of input.action === "install"
      ? [...new Set(selected.map((row) => row.source))].map((src) => ({
          action: "install" as const,
          source: src,
          selections: selected
            .filter((row) => row.source === src)
            .map(({ name, digest }) => ({ name, digest })),
        }))
      : [input]) {
      const response = await run({ environmentId, input: action });
      if (response._tag === "Failure") {
        setError(formatEnvironmentQueryError(response.cause, m));
        return;
      }
      setResult(response.value);
    }
    setSelected([]);
  };
  const execute = (input: SkillManagerInput) => {
    setBusy(true);
    setError("");
    return submit(input).finally(() => setBusy(false));
  };
  const checkUpdates = useEffectEvent((signal: AbortSignal) => {
    void run({ environmentId, input: { action: "check" } }, { signal }).then((response) => {
      if (signal.aborted) return;
      setBusy(false);
      if (response._tag === "Success") setResult(response.value);
      else setError(formatEnvironmentQueryError(response.cause, m));
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hold the repository check RPC only while this update panel is open and cancel on close.
  useEffect(() => {
    if (!updateLabel) return;
    const controller = new AbortController();
    checkUpdates(controller.signal);
    return () => controller.abort();
  }, [updateLabel]);
  // Keep the update summary quiet when this machine has no skill changes.
  if (updateLabel && !error && !busy && result?.items.length === 0 && !result.warnings.length)
    return null;
  const blockClassName = updateLabel ? undefined : "px-3 py-3 sm:px-4";
  const messages = Boolean(error || result?.warnings.length || result?.items.length === 0);
  const blocks = (
    <>
      {!updateLabel ? (
        <div className={cn("@container space-y-2", blockClassName)}>
          <div className="flex flex-col gap-2 @min-[36rem]:flex-row">
            <div className="min-w-0 flex-1">
              <Input
                placeholder={gt`GitHub owner/repo or absolute folder`}
                value={source}
                aria-label={gt`Skill source`}
                onChange={(e) => setSource(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-2 *:max-w-full *:flex-auto @min-[36rem]:shrink-0">
              <Button
                size="multiline"
                disabled={busy || !source.trim()}
                onClick={() => void execute({ action: "scan", source })}
              >
                <T>Find skills</T>
              </Button>
              <Button
                size="multiline"
                variant="outline"
                aria-describedby={packageHintId}
                disabled={busy || !source.trim()}
                onClick={() => void execute({ action: "scan", source: "intent:" + source.trim() })}
              >
                <T>Scan package skills</T>
              </Button>
            </div>
          </div>
          <p id={packageHintId} className="text-xs text-pretty text-muted-foreground">
            <T>
              For TanStack Intent, enter a project folder to scan its installed packages for skills.
            </T>
          </p>
        </div>
      ) : null}
      <div className={cn("@container", blockClassName)}>
        <div className="flex flex-wrap items-center gap-2 *:max-w-full *:flex-auto @min-[36rem]:*:flex-none">
          {!updateLabel ? (
            <Button
              size="multiline"
              variant="outline"
              disabled={busy}
              onClick={() => void execute({ action: "list" })}
            >
              <T>Installed skills</T>
            </Button>
          ) : null}
          <Button
            size="multiline"
            variant="outline"
            disabled={busy}
            onClick={() => void execute({ action: "check" })}
          >
            {updateLabel
              ? gt`Check skills on ${{ machine: updateLabel }}`
              : gt`Check for new and updated skills`}
          </Button>
          {busy ? (
            <span role="status" className="text-xs text-muted-foreground">
              <T>Checking skills…</T>
            </span>
          ) : null}
        </div>
      </div>
      {messages ? (
        <div
          className={cn("space-y-1 text-xs wrap-anywhere text-muted-foreground", blockClassName)}
        >
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
          {result?.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
          {result?.items.length === 0 ? (
            <p>
              <T>No matching skills.</T>
            </p>
          ) : null}
        </div>
      ) : null}
      {result?.items.length ? (
        <div className="max-h-72 divide-y divide-border/50 overflow-auto">
          {result.items.map((row) => (
            <div
              key={row.source + row.name + row.digest}
              className={cn("flex items-center gap-4", blockClassName ?? "py-2")}
            >
              <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                <p className="font-medium">{row.name}</p>
                <p className="text-xs text-muted-foreground">
                  {row.packageName ? row.packageName + " · " : ""}
                  {row.source}
                </p>
                <p className="text-xs">{row.description}</p>
              </div>
              {row.status === "installed" ? (
                <Switch
                  disabled={busy}
                  aria-label={row.name}
                  checked={row.enabled}
                  onCheckedChange={(on) =>
                    void execute({
                      action: on ? "enable" : "disable",
                      selections: [{ name: row.name, digest: row.digest }],
                    })
                  }
                />
              ) : row.status === "conflict" ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  <T>Name conflict</T>
                </span>
              ) : (
                <label className="flex shrink-0 items-center gap-2 text-xs">
                  {row.status === "new" ? gt`New` : gt`Update`}
                  <Checkbox
                    disabled={busy}
                    checked={selected.includes(row)}
                    aria-label={row.name}
                    onCheckedChange={(checked) =>
                      setSelected(
                        checked ? [...selected, row] : selected.filter((item) => item !== row),
                      )
                    }
                  />
                </label>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {selected.length ? (
        <div className={cn("flex justify-end", blockClassName)}>
          <Button disabled={busy} onClick={() => void execute({ action: "install" })}>
            <T>Install selected skills</T>
          </Button>
        </div>
      ) : null}
    </>
  );
  if (updateLabel) return <div className="space-y-2 text-sm">{blocks}</div>;
  return (
    <SettingsSection
      title={gt`Shared skills`}
      className="text-sm"
      description={
        <T>
          Install only trusted skills. One switch controls the default Claude and Codex skill
          folders on this machine. Start a fresh session after changes.
        </T>
      }
    >
      {blocks}
    </SettingsSection>
  );
}
