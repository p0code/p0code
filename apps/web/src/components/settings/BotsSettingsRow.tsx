import { useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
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
import {
  useProfileProjects,
  useProfileThreads,
  useProjects,
  useSteadyThreadShells,
  waitForThreadShell,
} from "~/state/entities";
import { primarySeparatingAccountProfileSettingsAtom } from "~/state/projects";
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
import {
  matchesScheduledTaskScope,
  scheduledTaskDefaultModel,
} from "./scheduledTasksSettings.logic";
import { SettingsRow, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

const noProviders = Atom.make(null);
const avatars = ["🤖", "🦊", "🦉", "🐙"];
const prefix = (avatar: string) => `${avatar} Bot · `;

// Keep bots created before profile registration discoverable until saved or renamed.
const legacyPrefix = (title: string) =>
  avatars.map(prefix).find((marker) => title.startsWith(marker));

export function BotsSettingsRow() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const router = useRouter();
  const { scope, connectedEnvironments, environments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthOrchestrationOperateScope);
  const configurable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const primaryProfiles = useAtomValue(primarySeparatingAccountProfileSettingsAtom);
  const projects = useProfileProjects(useProjects()).filter(
    (project) =>
      project.archivedAt == null &&
      !project.isScratch &&
      matchesScheduledTaskScope(scope, project.environmentId, project.id),
  );
  const destinations = projects.flatMap((project) => {
    const host = connectedEnvironments.find((env) => env.environmentId === project.environmentId);
    if (
      !host?.serverConfig?.environment.capabilities.threadAutoSettleOptOut ||
      !writable.has(project.environmentId) ||
      !configurable.has(project.environmentId)
    )
      return [];
    return [
      {
        key: scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
        label: `${project.title} · ${host.label}`,
        project,
        config: host.serverConfig,
        profiles: primaryProfiles ?? host.serverConfig.settings,
      },
    ];
  });
  const hosts = new Map(environments.map((env) => [env.environmentId, env]));
  const bots = useProfileThreads(useSteadyThreadShells()).filter(
    (thread) =>
      thread.archivedAt === null &&
      matchesScheduledTaskScope(scope, thread.environmentId, thread.projectId) &&
      (hosts.get(thread.environmentId)?.serverConfig?.settings.botThreads?.[thread.id] ||
        legacyPrefix(thread.title)),
  );
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("🤖");
  const [instructions, setInstructions] = useState("");
  const [destination, setDestination] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useOrchestrationCommand(threadEnvironment.create);
  const { pinThread, setThreadAutoSettle } = useThreadActions();
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const selected = destinations.find((item) => item.key === destination);

  const [choice, setChoice] = useState<ModelSelection | null>(null);
  const providers =
    useAtomValue(
      selected ? serverEnvironment.providersValueAtom(selected.project.environmentId) : noProviders,
    ) ?? [];
  const settings = useMergedSettings(selected?.config.settings ?? DEFAULT_SERVER_SETTINGS);
  const entries = providerInstanceEntriesFor(providers, settings, selected?.project.id ?? null);
  const first = entries[0];
  const modelSelection = choice
    ? entries.some((entry) => entry.instanceId === choice.instanceId && entry.enabled)
      ? choice
      : null
    : scheduledTaskDefaultModel(settings, selected?.project ?? null, entries);
  const activeProfile =
    selected &&
    (resolveActiveAccountProfile(selected.profiles) ?? selected.profiles.accountProfiles[0]);

  async function pinBot(ref: ScopedThreadRef) {
    const result = await pinThread(ref);
    if (result._tag === "Success") return true;
    setError(
      gt`Bot saved. Choose Pin thread in the thread menu to show it with your pinned threads.`,
    );
    return false;
  }

  async function createBot() {
    if (pending || !selected || !name.trim() || !modelSelection) return;
    const { project } = selected;
    const { environmentId } = project;
    const threadId = newThreadId();
    const ref = scopeThreadRef(environmentId, threadId);
    const here = router.state.location.href;
    setError(null);
    setPending(true);
    try {
      const created = await create({
        environmentId,
        input: {
          threadId,
          projectId: project.id,
          title: prefix(avatar) + name.trim(),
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
      setEditing(false);
      setName("");
      setInstructions("");
      setDestination("");
      setChoice(null);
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
      {...searchable("bots")}
      description={gt`Keep an agent in a long-running thread. Work continues when you close the client if the host stays online.`}
      control={
        !editing && (
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setError(null);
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
          className="mt-3 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) void createBot().finally(() => setPending(false));
          }}
        >
          <fieldset disabled={pending} className="space-y-3">
            <div className="flex items-center gap-2">
              <Select
                value={avatar}
                onValueChange={(value) => {
                  if (value) setAvatar(value);
                }}
              >
                <SelectTrigger aria-label={gt`Bot avatar`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {avatars.map((icon) => (
                    <SelectItem key={icon} value={icon}>
                      {icon}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Input
                aria-label={gt`Bot name`}
                placeholder={gt`Bot name`}
                value={name}
                maxLength={60}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            {destinations.length > 0 ? (
              <Select
                value={selected?.key ?? null}
                onValueChange={(value) => {
                  setDestination(value ?? "");
                  setChoice(null);
                }}
              >
                <SelectTrigger aria-label={gt`Project and machine`} className="w-full">
                  <SelectValue>{selected?.label ?? gt`Choose project and machine`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {destinations.map((item) => (
                    <SelectItem key={item.key} value={item.key}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>Connect a machine with a writable project and long-running thread support.</T>
              </p>
            )}
            {selected && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>{activeProfile?.name ?? gt`Model`}</span>
                {first && (
                  <ProviderModelPicker
                    environmentId={selected.project.environmentId}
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
            <Textarea
              aria-label={gt`Starting instructions`}
              placeholder={gt`What should this bot help with?`}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
            />
            <p className="text-sm text-muted-foreground">
              <T>
                Uses the project folder directly. Review the instructions, model and permissions in
                chat before sending.
              </T>
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing(false);
                  setName("");
                  setDestination("");
                  setChoice(null);
                  setInstructions("");
                  setError(null);
                }}
              >
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!selected || !name.trim() || !modelSelection || pending}
              >
                <T>Create and open</T>
              </Button>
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
            titlePrefix={legacyPrefix(bot.title)}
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
