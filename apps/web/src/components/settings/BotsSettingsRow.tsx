import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  type AccountProfileId,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ModelSelection,
  type ScopedThreadRef,
  resolveActiveAccountProfile,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { newThreadId } from "~/lib/utils";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useMergedSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useProfileProjects, useProjects, waitForThreadShell } from "~/state/entities";
import { primaryAccountProfileSettingsAtom, projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentsWithScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { BotThreadRow } from "./BotThreadRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { scheduledTaskDefaultModel } from "./scheduledTasksSettings.logic";
import { SettingsRow, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { BOT_AVATARS, botTitlePrefix, legacyBotPrefix } from "../botTitles";
import { useProfileBots } from "./useProfileBots";

const noProviders = Atom.make(null);

export function BotsSettingsRow() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const router = useRouter();
  const { visibleEnvironments: environments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const configurable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const primaryProfiles = useAtomValue(primaryAccountProfileSettingsAtom);
  const projects = useProfileProjects(useProjects()).filter(
    (project) => project.archivedAt == null && !project.isScratch,
  );
  const destinations = environments.flatMap(
    ({ environmentId, label, connection, serverConfig }) => {
      if (
        !serverConfig?.environment.capabilities.threadAutoSettleOptOut ||
        !availableScratchWorkspaceRoot(connection.phase, serverConfig) ||
        !writable.has(environmentId) ||
        !configurable.has(environmentId)
      )
        return [];
      return [
        {
          environmentId,
          label,
          config: serverConfig,
          profiles: primaryProfiles ?? serverConfig.settings,
        },
      ];
    },
  );
  const hosts = new Map(environments.map((env) => [env.environmentId, env]));
  const bots = useProfileBots();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("🤖");
  const [instructions, setInstructions] = useState("");
  const [destination, setDestination] = useState<EnvironmentId | null>(null);
  const [profileId, setProfileId] = useState<AccountProfileId | null>(null);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useOrchestrationCommand(threadEnvironment.create);
  const { pinThread, setThreadAutoSettle } = useThreadActions();
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const selected = destinations.find((item) => item.environmentId === destination);

  const [choice, setChoice] = useState<ModelSelection | null>(null);
  const providers =
    useAtomValue(
      selected ? serverEnvironment.providersValueAtom(selected.environmentId) : noProviders,
    ) ?? [];
  const profiles =
    selected?.profiles.accountProfiles.filter(
      (profile) =>
        profile.linkedEnvironmentIds.length === 0 ||
        profile.linkedEnvironmentIds.includes(selected.environmentId),
    ) ?? [];
  const defaultProfile =
    selected && (resolveActiveAccountProfile(selected.profiles) ?? profiles[0]);
  const activeProfile = profiles.find(
    (profile) => profile.id === (profileId ?? defaultProfile?.id),
  );
  const merged = useMergedSettings(selected?.config.settings ?? DEFAULT_SERVER_SETTINGS);
  const settings =
    selected && activeProfile
      ? {
          ...merged,
          accountProfiles: selected.profiles.accountProfiles,
          activeAccountProfileId: activeProfile.id,
          defaultModelSelection:
            activeProfile.defaultModelSelection ?? merged.defaultModelSelection,
        }
      : merged;
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled,
  );
  const first = entries[0];
  const modelSelection = choice
    ? entries.some((entry) => entry.instanceId === choice.instanceId)
      ? choice
      : null
    : scheduledTaskDefaultModel(settings, null, entries);
  const canCreate =
    selected !== undefined &&
    (selected.profiles.accountProfiles.length === 0 || activeProfile !== undefined) &&
    name.trim().length > 0 &&
    modelSelection !== null &&
    !pending;

  function resetForm() {
    setEditing(false);
    setAvatar("🤖");
    setName("");
    setInstructions("");
    setDestination(null);
    setProfileId(null);
    setChoice(null);
    setError(null);
  }

  async function pinBot(ref: ScopedThreadRef) {
    const result = await pinThread(ref);
    if (result._tag === "Success") return true;
    setError(
      gt`Bot saved. Choose Pin thread in the thread menu to show it with your pinned threads.`,
    );
    return false;
  }

  async function createBot() {
    if (!canCreate) return;
    const { environmentId } = selected;
    const threadId = newThreadId();
    const ref = scopeThreadRef(environmentId, threadId);
    const here = router.state.location.href;
    setError(null);
    setPending(true);
    try {
      const scratch = await openScratch({ environmentId, input: {} });
      if (scratch._tag !== "Success") {
        setError(gt`Could not start without a project`);
        return;
      }
      const created = await create({
        environmentId,
        input: {
          threadId,
          projectId: scratch.value.id,
          title: botTitlePrefix(avatar) + name.trim(),
          modelSelection,
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
        },
      });
      if (!AsyncResult.isSuccess(created)) {
        setError(gt`Could not confirm creation. Check the thread list before trying again.`);
        return;
      }
      if (instructions.trim()) useComposerDraftStore.getState().setPrompt(ref, instructions.trim());
      resetForm();
      const result = await setThreadAutoSettle(ref, false);
      const registered = await update({
        environmentId,
        input: {
          patch: {
            botThreads: {
              [threadId]: { profileId: activeProfile?.id ?? null, allowMessages: false },
            },
          },
        },
      });
      if (registered._tag !== "Success") {
        setError(
          gt`Thread created. Use Save bot to profile below to retry after checking the host version and permissions.`,
        );
        return;
      }
      const pinned = await pinBot(ref);
      if (result._tag !== "Success") {
        setError(
          gt`Bot created. Choose Mark as long-running in the thread menu to prevent automatic settlement.`,
        );
        return;
      }
      if (!pinned) return;
      await waitForThreadShell(ref);
      if (router.state.location.href === here) {
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        });
      }
    } catch {
      setError(gt`Could not confirm creation. Check the thread list before trying again.`);
    }
  }

  return (
    <SettingsRow
      {...searchable("manage-bots")}
      className={editing ? "pb-4" : undefined}
      title={editing ? gt`New bot` : gt`Bots`}
      description={
        !editing &&
        gt`Keep an agent in a long-running thread. Work continues when you close the client if the host stays online.`
      }
      control={
        !editing && (
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setError(null);
              setDestination(destinations.length === 1 ? destinations[0]!.environmentId : null);
              setEditing(true);
            }}
          >
            <T>New bot</T>
          </Button>
        )
      }
    >
      {editing && (
        <form
          className="@container mt-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) void createBot().finally(() => setPending(false));
          }}
        >
          <fieldset disabled={pending} className="min-w-0 space-y-4 text-sm">
            <div className="grid gap-3 @min-[26rem]:grid-cols-[minmax(0,1fr)_auto]">
              <label className="grid min-w-0 gap-1.5">
                <span className="font-medium">
                  <T>Bot name</T>
                </span>
                <Input
                  value={name}
                  maxLength={60}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <fieldset>
                <legend className="mb-1.5 font-medium">
                  <T>Bot avatar</T>
                </legend>
                <div className="flex gap-1">
                  {BOT_AVATARS.map((icon) => (
                    <label key={icon} className="cursor-pointer">
                      <input
                        className="peer sr-only"
                        type="radio"
                        name="avatar"
                        value={icon}
                        checked={avatar === icon}
                        onChange={() => setAvatar(icon)}
                      />
                      <span className="flex size-9 items-center justify-center rounded-lg border border-transparent text-lg hover:bg-muted peer-checked:border-primary peer-checked:bg-primary/10 peer-focus-visible:ring-2 peer-focus-visible:ring-inset peer-focus-visible:ring-ring">
                        {icon}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>
            {destinations.length > 0 ? (
              <div
                className={profiles.length > 0 ? "grid gap-3 @min-[26rem]:grid-cols-2" : undefined}
              >
                <div className="grid min-w-0 gap-1.5">
                  <span className="font-medium">
                    <T>Machine</T>
                  </span>
                  <Select
                    value={selected?.environmentId ?? null}
                    onValueChange={(value) => {
                      setDestination(value);
                      setProfileId(null);
                      setChoice(null);
                      setError(null);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Machine`} className="w-full min-w-0">
                      <SelectValue>{selected?.label ?? gt`Choose a machine`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false} className="max-h-60">
                      {destinations.map((item) => (
                        <SelectItem key={item.environmentId} value={item.environmentId}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                {profiles.length > 0 && (
                  <div className="grid min-w-0 gap-1.5">
                    <span className="font-medium">
                      <T>Profile</T>
                    </span>
                    <Select
                      value={activeProfile?.id ?? null}
                      disabled={profiles.length === 1 && !!activeProfile}
                      onValueChange={(value) => {
                        setProfileId(value);
                        setChoice(null);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Profile`} className="w-full min-w-0">
                        <SelectValue>{activeProfile?.name ?? gt`Choose a profile`}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false} className="max-h-60">
                        {profiles.map((profile) => (
                          <SelectItem key={profile.id} value={profile.id}>
                            {profile.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>
                  Connect a machine that supports No project and long-running threads. You need
                  access to create threads and change settings.
                </T>
              </p>
            )}
            {selected && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-medium">
                  <T>Model</T>
                </span>
                {first && (
                  <ProviderModelPicker
                    environmentId={selected.environmentId}
                    activeInstanceId={modelSelection?.instanceId ?? first.instanceId}
                    model={modelSelection?.model ?? ""}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={getCustomModelOptionsByInstance(
                      settings,
                      providers,
                      modelSelection?.instanceId,
                      modelSelection?.model,
                    )}
                    isComposerOwned={false}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    disabled={pending}
                    onInstanceModelChange={(id, model) =>
                      setChoice(createModelSelection(id, model))
                    }
                  />
                )}
                {!modelSelection && (
                  <p className="basis-full text-xs text-muted-foreground">
                    <T>Choose an available model on this machine.</T>
                  </p>
                )}
              </div>
            )}
            <label className="grid gap-1.5">
              <span className="flex items-baseline gap-2 font-medium">
                <T>Starting instructions</T>
                <span className="text-xs font-normal text-muted-foreground">
                  <T>Optional</T>
                </span>
              </span>
              <Textarea
                aria-label={gt`Starting instructions`}
                placeholder={gt`What should this bot help with?`}
                rows={3}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
              <p className="min-w-40 flex-1 text-xs text-muted-foreground">
                <T>Opens a draft in No project. Nothing runs until you send it.</T>
              </p>
              <div className="ml-auto flex gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={resetForm}>
                  <T>Cancel</T>
                </Button>
                <Button type="submit" size="sm" disabled={!canCreate}>
                  <T>Create and open</T>
                </Button>
              </div>
            </div>
          </fieldset>
        </form>
      )}
      {error && (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {bots.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          <T>Drop text or files onto a bot to review them in its draft before sending.</T>
        </p>
      )}
      {bots.map((bot) => {
        const host = hosts.get(bot.environmentId);
        const project = projects.find(
          (item) => item.environmentId === bot.environmentId && item.id === bot.projectId,
        );
        const registration = host?.serverConfig?.settings.botThreads?.[bot.id];
        const profileSettings = primaryProfiles ?? host?.serverConfig?.settings;
        const profiles = profileSettings?.accountProfiles ?? [];
        const profile = registration
          ? (profiles.find((item) => item.id === registration.profileId) ?? profiles[0])
          : profileSettings && (resolveActiveAccountProfile(profileSettings) ?? profiles[0]);
        const connected = host?.connection.phase === "connected";
        const canOperate = connected && writable.has(bot.environmentId);
        return (
          <BotThreadRow
            key={scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id))}
            bot={bot}
            pinBot={pinBot}
            titlePrefix={legacyBotPrefix(bot.title)}
            registration={registration}
            profiles={profiles}
            profile={profile}
            host={host?.label}
            project={project?.title}
            connected={connected}
            canOperate={canOperate}
            canManage={canOperate && configurable.has(bot.environmentId)}
          />
        );
      })}
    </SettingsRow>
  );
}
