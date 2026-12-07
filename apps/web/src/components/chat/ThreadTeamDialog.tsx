import {
  type AgentTeam,
  type TeamAgent,
  type EnvironmentId,
  type ThreadId,
  isDelegatedAppThread,
  resolveAgentTeam,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { TeamEditor } from "../settings/TeamEditor";

type TeamChoice = "default" | "off" | "custom";

/**
 * The thread a team applies to. Delegated children never run one (the server skips them), so they
 * get none here either; otherwise the orchestrator sync would overwrite the model they were given.
 */
export function teamThreadIdFor(
  threadId: ThreadId | null,
  thread: Parameters<typeof isDelegatedAppThread>[0] | undefined,
): ThreadId | null {
  return thread !== undefined && isDelegatedAppThread(thread) ? null : threadId;
}

/**
 * The thread's team dialog. It stays mounted while closed so the orchestrator is applied to the
 * model picker even when nobody opens it.
 */
export function ThreadTeamDialog({
  environmentId,
  threadId,
  disabled,
  open,
  onClose,
  onOrchestratorChange,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  disabled: boolean;
  open: boolean;
  onClose: () => void;
  onOrchestratorChange: (agent: TeamAgent) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const activeTeam = threadId ? resolveAgentTeam(settings, threadId) : null;
  const applied = useRef("");
  const signature = JSON.stringify([threadId, activeTeam?.orchestrator]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the persisted provider session model in sync with team settings arriving from other clients.
  useEffect(() => {
    if (disabled) return;
    if (applied.current === signature) return;
    applied.current = signature;
    if (activeTeam) onOrchestratorChange(activeTeam.orchestrator);
  }, [signature, activeTeam, onOrchestratorChange, disabled]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPopup>
        {threadId ? (
          <ThreadTeamForm environmentId={environmentId} threadId={threadId} onClose={onClose} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** Mounted with the popup, so every opening starts from the saved choice. */
function ThreadTeamForm({
  environmentId,
  threadId,
  onClose,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onClose: () => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const activeTeam = resolveAgentTeam(settings, threadId);
  const saved = settings.threadTeams?.[threadId];
  const [choice, setChoice] = useState<TeamChoice>(
    saved === undefined || saved === "default" ? "default" : activeTeam ? "custom" : "off",
  );
  const [draft, setDraft] = useState<AgentTeam | null>(activeTeam);
  const labels = { default: gt("Use global default"), off: gt("Off"), custom: gt("Custom team") };
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Thread team</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <Select value={choice} onValueChange={(value) => value && setChoice(value)}>
          <SelectTrigger aria-label={gt("Thread team")}>
            <SelectValue>{labels[choice]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="default">{labels.default}</SelectItem>
            <SelectItem value="off">{labels.off}</SelectItem>
            <SelectItem value="custom">{labels.custom}</SelectItem>
          </SelectPopup>
        </Select>
        {choice === "custom" ? (
          <TeamEditor
            team={draft}
            onChange={setDraft}
            environmentId={environmentId}
            settings={settings}
          />
        ) : null}
        <p className="text-xs text-muted-foreground">
          <T>
            Changes apply on the next turn. Member instructions and model choices guide the
            orchestrator; they are not enforced by the delegation tool.
          </T>
        </p>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          disabled={choice === "custom" && !draft}
          onClick={() => {
            const threadTeams = {
              [threadId]:
                choice === "default" ? ("default" as const) : choice === "off" ? null : draft,
            };
            update({ threadTeams }, { onSaved: onClose });
          }}
        >
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}
