import {
  type AgentTeam,
  type TeamAgent,
  type EnvironmentId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { newMessageId } from "../../lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function TeamEditor({
  team,
  onChange,
  environmentId,
  settings,
}: {
  team: AgentTeam | null;
  onChange: (team: AgentTeam | null) => void;
  environmentId: EnvironmentId | null;
  settings: UnifiedSettings;
}) {
  const gt = useGT();
  const providersByEnvironment = useEnvironmentProviders();
  const entries = providerInstanceEntriesFor(
    (environmentId ? providersByEnvironment.get(environmentId) : undefined) ??
      EMPTY_SERVER_PROVIDERS,
    settings,
    null,
  );
  const modelOptions = new Map(
    entries.map((entry) => [entry.instanceId, getAppModelOptionsForInstance(settings, entry)]),
  );
  const newAgent =
    entries.flatMap((entry) =>
      entry.enabled && !String(entry.driverKind).toLowerCase().includes("openrouter")
        ? (modelOptions.get(entry.instanceId) ?? [])
            .filter((model) => !model.slug.toLowerCase().includes("openrouter/"))
            .map((model) => ({ providerInstanceId: entry.instanceId, model: model.slug }))
        : [],
    )[0] ?? null;
  const agentPicker = (agent: TeamAgent, change: (agent: TeamAgent) => void) => {
    const entry = entries.find((entry) => entry.instanceId === agent.providerInstanceId);
    return (
      <div className="flex flex-wrap items-center gap-2">
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={agent.providerInstanceId}
          model={agent.model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={modelOptions}
          triggerAriaLabel={gt("Team model")}
          onInstanceModelChange={(providerInstanceId, model) =>
            change({ providerInstanceId, model })
          }
        />
        {entry ? (
          <TraitsPicker
            provider={entry.driverKind}
            models={entry.models}
            model={agent.model}
            modelOptions={agent.options ?? []}
            allowPromptInjectedEffort={false}
            onModelOptionsChange={(options) => change({ ...agent, options: options ?? [] })}
          />
        ) : null}
      </div>
    );
  };
  if (!team)
    return (
      <Button
        variant="outline"
        disabled={!newAgent}
        onClick={() => newAgent && onChange({ orchestrator: newAgent, members: [] })}
      >
        <T>Create team</T>
      </Button>
    );
  const replace = (index: number, patch: Partial<AgentTeam["members"][number]>) =>
    onChange({
      ...team,
      members: team.members.map((member, i) => (i === index ? { ...member, ...patch } : member)),
    });
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-sm font-medium">
          <T>Orchestrator</T>
        </p>
        {agentPicker(team.orchestrator, (orchestrator) => onChange({ ...team, orchestrator }))}
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          The orchestrator delegates hard work to members and combines their results. Independent
          tasks run in parallel.
        </T>
      </p>
      {team.members.map((member, index) => (
        <div key={member.id} className="space-y-2 rounded-lg border p-3">
          <Input
            value={member.name}
            aria-label={gt("Member name")}
            placeholder={gt("Member name")}
            onChange={(event) => replace(index, { name: event.target.value })}
          />
          {agentPicker(member, (agent) =>
            replace(index, { ...agent, options: agent.options ?? [] }),
          )}
          <Input
            value={member.whenToUse}
            aria-label={gt("When to use")}
            placeholder={gt("When to use")}
            onChange={(event) => replace(index, { whenToUse: event.target.value })}
          />
          <Textarea
            value={member.instructions}
            aria-label={gt("Member instructions")}
            placeholder={gt("Member instructions")}
            onChange={(event) => replace(index, { instructions: event.target.value })}
          />
          <Select
            value={member.runtimeMode}
            onValueChange={(runtimeMode) => runtimeMode && replace(index, { runtimeMode })}
          >
            <SelectTrigger aria-label={gt("Member access")}>
              <SelectValue>
                {member.runtimeMode === "inherit"
                  ? gt("Inherit thread access")
                  : gt("Pause for human approval")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="inherit">
                <T>Inherit thread access</T>
              </SelectItem>
              <SelectItem value="approval-required">
                <T>Pause for human approval</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          <Button
            variant="ghost-destructive"
            size="sm"
            onClick={() =>
              onChange({ ...team, members: team.members.filter((_, i) => i !== index) })
            }
          >
            <T>Remove member</T>
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        size="sm"
        disabled={!newAgent}
        onClick={() =>
          newAgent &&
          onChange({
            ...team,
            members: [
              ...team.members,
              {
                ...newAgent,
                id: newMessageId(),
                name: "",
                whenToUse: "",
                instructions: "",
                runtimeMode: "inherit",
              },
            ],
          })
        }
      >
        <T>Add member</T>
      </Button>
    </div>
  );
}
