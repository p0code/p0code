import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  type CloudAgentDetail,
  type CloudAgentSummary,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { msg, T, useGT } from "gt-react";

import { m } from "../../i18n/messages";
import {
  cloudAgentFollowUp,
  cloudAgentGet,
  cloudAgentLaunch,
  cloudAgentList,
} from "../../state/cloudAgents";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  cloudAgentIsRunning,
  cloudAgentOriginLabel,
  cloudAgentStatus,
  isCloudAgentSupported,
  providerDisplayName,
} from "./cloudAgents.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description:
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : m(msg("The cloud agent operation failed.")),
  });
}

interface CloudAgentsSettingsProps {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
}

export function CloudAgentsSettings({
  environmentId,
  providers,
  readOnly,
}: CloudAgentsSettingsProps) {
  const gt = useGT();
  const listAgents = useAtomCommand(cloudAgentList, { reportFailure: false });
  const launchAgent = useAtomCommand(cloudAgentLaunch, { reportFailure: false });
  const getAgent = useAtomCommand(cloudAgentGet, { reportFailure: false });
  const followUpAgent = useAtomCommand(cloudAgentFollowUp, { reportFailure: false });
  const canRead = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(
    () => (providers.find(isCloudAgentSupported) ?? providers[0])?.instanceId ?? null,
  );
  const [accountKey, setAccountKey] = useState<string | null>(null);
  const [accountLabel, setAccountLabel] = useState<string | null>(null);
  const [accountInstanceId, setAccountInstanceId] = useState<ProviderInstanceId | null>(null);
  const [agents, setAgents] = useState<ReadonlyArray<CloudAgentSummary>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listedInstanceId, setListedInstanceId] = useState<ProviderInstanceId | null>(null);
  const [details, setDetails] = useState<Readonly<Record<string, CloudAgentDetail>>>({});
  const [loading, setLoading] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [refreshingAgentId, setRefreshingAgentId] = useState<string | null>(null);
  const [followingAgentId, setFollowingAgentId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [startingRef, setStartingRef] = useState("");
  const [autoCreatePR, setAutoCreatePR] = useState(false);
  const [followUpDrafts, setFollowUpDrafts] = useState<Readonly<Record<string, string>>>({});
  const generation = useRef(0);

  const selectedProvider =
    providers.find((provider) => provider.instanceId === selectedInstanceId) ?? null;
  const supported = selectedProvider !== null && isCloudAgentSupported(selectedProvider);
  const serverAccountLabel =
    accountInstanceId !== null && accountInstanceId === selectedInstanceId ? accountLabel : null;

  const loadAgents = async (instanceId: ProviderInstanceId, cursor?: string) => {
    const run = generation.current;
    if (!canRead) return;
    setLoading(true);
    const result = await listAgents({
      environmentId,
      input: {
        instanceId,
        limit: 20,
        ...(cursor ? { cursor } : {}),
      },
    });
    if (run !== generation.current) return;
    setLoading(false);
    if (result._tag === "Success") {
      const sameAccount = accountKey === result.value.origin.accountKey;
      if (!sameAccount || !cursor) {
        setDetails({});
        setFollowUpDrafts({});
      }
      if (accountKey && !sameAccount) setPrompt("");
      setAccountKey(result.value.origin.accountKey);
      setAgents((current) =>
        cursor && sameAccount ? [...current, ...result.value.agents] : result.value.agents,
      );
      setNextCursor(result.value.nextCursor ?? null);
      setListedInstanceId(instanceId);
      setAccountInstanceId(instanceId);
      setAccountLabel(result.value.origin.accountLabel);
      return;
    }
    setAccountKey(null);
    setAccountLabel(null);
    setAgents([]);
    setDetails({});
    setFollowUpDrafts({});
    setNextCursor(null);
    reportFailure(gt`Could not list cloud agents`, result);
  };

  const selectInstance = (instanceId: ProviderInstanceId) => {
    generation.current += 1;
    setSelectedInstanceId(instanceId);
    setAgents([]);
    setNextCursor(null);
    setListedInstanceId(null);
    setDetails({});
    setAccountLabel(null);
    setAccountInstanceId(null);
    setAccountKey(null);
    setPrompt("");
    setRepositoryUrl("");
    setStartingRef("");
    setAutoCreatePR(false);
    setFollowUpDrafts({});
    setLoading(false);
    setLaunching(false);
    setRefreshingAgentId(null);
    setFollowingAgentId(null);
    if (
      providers.some(
        (provider) => provider.instanceId === instanceId && isCloudAgentSupported(provider),
      )
    )
      void loadAgents(instanceId);
  };

  const launch = async () => {
    if (
      selectedProvider === null ||
      !supported ||
      accountKey === null ||
      loading ||
      launching ||
      prompt.trim().length === 0 ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    const instanceId = selectedProvider.instanceId;
    const run = generation.current;
    setLaunching(true);
    const trimmedRepo = repositoryUrl.trim();
    const result = await launchAgent({
      environmentId,
      input: {
        instanceId,
        accountKey,
        prompt: prompt.trim(),
        autoCreatePR,
        ...(trimmedRepo.length > 0
          ? {
              repositories: [
                {
                  url: trimmedRepo,
                  ...(startingRef.trim().length > 0 ? { startingRef: startingRef.trim() } : {}),
                },
              ],
            }
          : {}),
      },
    });
    if (run !== generation.current) return;
    setLaunching(false);
    if (result._tag === "Success") {
      setPrompt("");
      setAgents((current) =>
        current.some((agent) => agent.id === result.value.id)
          ? current
          : [result.value, ...current],
      );
      setListedInstanceId(instanceId);
      toastManager.add({
        type: "success",
        title: gt`Cloud agent launched on ${{ account: cloudAgentOriginLabel(result.value.origin) }}`,
      });
      return;
    }
    reportFailure(gt`Could not launch the cloud agent`, result);
  };

  const refreshAgent = async (agent: CloudAgentSummary) => {
    if (selectedProvider === null || refreshingAgentId !== null) return;
    const run = generation.current;
    setRefreshingAgentId(String(agent.id));
    const result = await getAgent({
      environmentId,
      input: { instanceId: selectedProvider.instanceId, agentId: agent.id },
    });
    if (run !== generation.current) return;
    setRefreshingAgentId(null);
    if (result._tag === "Success") {
      setDetails((current) => ({ ...current, [String(agent.id)]: result.value }));
      setAgents((current) =>
        current.map((candidate) =>
          candidate.id === agent.id
            ? {
                ...candidate,
                status: result.value.status,
                ...(result.value.latestRunId ? { latestRunId: result.value.latestRunId } : {}),
                ...(result.value.runStatus ? { runStatus: result.value.runStatus } : {}),
                ...(result.value.updatedAt ? { updatedAt: result.value.updatedAt } : {}),
              }
            : candidate,
        ),
      );
      return;
    }
    reportFailure(gt`Could not refresh this cloud agent`, result);
  };

  const sendFollowUp = async (agent: CloudAgentSummary) => {
    if (
      selectedProvider === null ||
      followingAgentId !== null ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    const text = (followUpDrafts[String(agent.id)] ?? "").trim();
    if (text.length === 0) return;
    const run = generation.current;
    setFollowingAgentId(String(agent.id));
    const result = await followUpAgent({
      environmentId,
      input: {
        instanceId: selectedProvider.instanceId,
        agentId: agent.id,
        prompt: text,
      },
    });
    if (run !== generation.current) return;
    setFollowingAgentId(null);
    if (result._tag === "Success") {
      setFollowUpDrafts((current) => ({ ...current, [String(agent.id)]: "" }));
      setAgents((current) =>
        current.map((candidate) =>
          candidate.id === agent.id
            ? {
                ...candidate,
                ...(result.value.runId ? { latestRunId: result.value.runId } : {}),
                ...(result.value.runStatus ? { runStatus: result.value.runStatus } : {}),
              }
            : candidate,
        ),
      );
      void refreshAgent(agent);
      return;
    }
    reportFailure(gt`Could not send the follow-up`, result);
  };

  if (!canRead) return null;
  const accountLine =
    selectedProvider === null
      ? gt`Add a provider instance to use cloud agents.`
      : !supported
        ? gt`${{ provider: providerDisplayName(selectedProvider) }} does not offer provider-hosted cloud agents.`
        : serverAccountLabel !== null
          ? gt`Cloud agents run on ${{ provider: providerDisplayName(selectedProvider) }} · ${{ account: serverAccountLabel }}. Existing agents stay with this account.`
          : gt`Select Refresh to verify the account before launching a cloud agent.`;

  return (
    <SettingsSection
      title={gt`Cloud agents`}
      description={gt`Agents hosted by the provider itself. Each one stays locked to the provider account it was launched under, even if you sign this instance in as someone else later.`}
    >
      <SettingsRow
        title={gt`Provider instance`}
        description={accountLine}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={selectedInstanceId ?? ""}
              disabled={providers.length === 0}
              onValueChange={(value) => {
                if (value === null) return;
                selectInstance(value as ProviderInstanceId);
              }}
            >
              <SelectTrigger
                aria-label={gt`Cloud agent provider instance`}
                size="sm"
                className="min-w-48"
              >
                <SelectValue>
                  {selectedProvider ? providerDisplayName(selectedProvider) : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {providers.map((provider) => (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    {providerDisplayName(provider)}
                    {isCloudAgentSupported(provider) ? "" : gt` (no cloud agents)`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                !canRead ||
                !supported ||
                loading ||
                launching ||
                refreshingAgentId !== null ||
                followingAgentId !== null ||
                selectedProvider === null
              }
              onClick={() => {
                if (selectedProvider === null) return;
                void loadAgents(selectedProvider.instanceId);
              }}
            >
              {loading ? gt`Loading` : gt`Refresh`}
            </Button>
          </div>
        }
      >
        {supported ? (
          <div className="grid gap-3 pt-1">
            <div className="grid gap-2">
              <Textarea
                size="sm"
                aria-label={gt`Cloud agent prompt`}
                placeholder={gt`Describe the task for the cloud agent…`}
                value={prompt}
                disabled={readOnly || launching}
                onChange={(event) => setPrompt(event.target.value)}
              />
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
                <Input
                  size="sm"
                  type="url"
                  aria-label={gt`Repository URL for the cloud agent`}
                  placeholder={gt`Repository URL (optional), e.g. https://github.com/org/repo`}
                  value={repositoryUrl}
                  disabled={readOnly || launching}
                  onValueChange={setRepositoryUrl}
                />
                <Input
                  size="sm"
                  aria-label={gt`Starting ref for the cloud agent repository`}
                  placeholder={gt`Starting ref (optional)`}
                  value={startingRef}
                  disabled={readOnly || launching}
                  onValueChange={setStartingRef}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    checked={autoCreatePR}
                    disabled={readOnly || launching}
                    onCheckedChange={setAutoCreatePR}
                    aria-label={gt`Open a pull request when the cloud agent finishes`}
                  />
                  <T>Open a pull request when it finishes</T>
                </label>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    readOnly ||
                    !canOperate ||
                    launching ||
                    loading ||
                    !accountKey ||
                    prompt.trim().length === 0
                  }
                  onClick={() => void launch()}
                >
                  {launching ? gt`Launching` : gt`Launch cloud agent`}
                </Button>
              </div>
            </div>

            {listedInstanceId === selectedInstanceId && agents.length === 0 && !loading ? (
              <p className="text-xs text-muted-foreground">
                <T>No cloud agents found on this account.</T>
              </p>
            ) : null}

            {agents.length > 0 ? (
              <div className="divide-y divide-border/60 border-y border-border/60">
                {agents.map((agent) => {
                  const detail = details[String(agent.id)];
                  const draft = followUpDrafts[String(agent.id)] ?? "";
                  return (
                    <div key={String(agent.id)} className="grid gap-2 py-3">
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-foreground">
                            {agent.name ?? String(agent.id)}
                          </p>
                          <p className="text-3xs text-muted-foreground">
                            {cloudAgentOriginLabel(agent.origin)}
                          </p>
                          <code className="block truncate text-3xs text-muted-foreground">
                            {String(agent.id)}
                          </code>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Badge variant={cloudAgentIsRunning(agent) ? "default" : "secondary"}>
                            {cloudAgentStatus(agent)}
                          </Badge>
                          {agent.url ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost-muted"
                              render={<a href={agent.url} target="_blank" rel="noreferrer" />}
                            >
                              <T>Open</T>
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost-muted"
                            disabled={!canRead || loading || refreshingAgentId !== null}
                            onClick={() => void refreshAgent(agent)}
                          >
                            {refreshingAgentId === String(agent.id) ? gt`Refreshing` : gt`Status`}
                          </Button>
                        </div>
                      </div>
                      {detail?.result ? (
                        <p className="text-xs whitespace-pre-wrap text-foreground">
                          {detail.result}
                        </p>
                      ) : null}
                      {detail?.branches && detail.branches.length > 0 ? (
                        <div className="grid gap-1">
                          {detail.branches.map((branch) => (
                            <p
                              key={`${branch.repoUrl}:${branch.branch ?? ""}`}
                              className="text-3xs text-muted-foreground"
                            >
                              {branch.repoUrl}
                              {branch.branch ? ` · ${branch.branch}` : ""}
                              {branch.prUrl ? (
                                <>
                                  {" · "}
                                  <a
                                    href={branch.prUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="underline underline-offset-2"
                                  >
                                    <T>Pull request</T>
                                  </a>
                                </>
                              ) : null}
                            </p>
                          ))}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-2">
                        <Textarea
                          size="sm"
                          aria-label={gt`Follow-up for ${{ agent: agent.name ?? String(agent.id) }}`}
                          placeholder={gt`Follow up on ${{ account: agent.origin.accountLabel }}…`}
                          value={draft}
                          disabled={readOnly || followingAgentId !== null}
                          onChange={(event) =>
                            setFollowUpDrafts((current) => ({
                              ...current,
                              [String(agent.id)]: event.target.value,
                            }))
                          }
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={
                            readOnly ||
                            !canOperate ||
                            loading ||
                            followingAgentId !== null ||
                            draft.trim().length === 0
                          }
                          onClick={() => void sendFollowUp(agent)}
                        >
                          {followingAgentId === String(agent.id) ? gt`Sending` : gt`Send follow-up`}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {nextCursor !== null && selectedProvider !== null ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                className="w-fit"
                disabled={
                  !canRead ||
                  loading ||
                  launching ||
                  refreshingAgentId !== null ||
                  followingAgentId !== null
                }
                onClick={() => void loadAgents(selectedProvider.instanceId, nextCursor)}
              >
                {loading ? gt`Loading` : gt`Load more`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
