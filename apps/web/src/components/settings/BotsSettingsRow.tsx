import { useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Link, useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { newThreadId } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import {
  useProfileProjects,
  useProfileThreads,
  useProjects,
  useSteadyThreadShells,
  waitForThreadShell,
} from "~/state/entities";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { canShareWithGuestAtom } from "../chat/guestShareAvailability";
import { openGuestShareDialog } from "../chat/guestShareDialogState";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

// An ordinary thread with a recognizable title on every client. Renaming away
// the prefix removes it from Labs without deleting history or changing access.
const avatars = ["🤖", "🦊", "🦉", "🐙"];
const prefix = (avatar: string) => `${avatar} Bot · `;

function BotShare({ threadRef }: { threadRef: ScopedThreadRef }) {
  const router = useRouter();
  const canShare = useAtomValue(canShareWithGuestAtom(threadRef.environmentId));
  return canShare ? (
    <Button
      size="sm"
      variant="ghost"
      onClick={async () => {
        const target = {
          to: "/$environmentId/$threadId" as const,
          params: buildThreadRouteParams(threadRef),
        };
        const path = router.buildLocation(target).pathname;
        await router.navigate(target);
        if (router.state.location.pathname === path) openGuestShareDialog(threadRef);
      }}
    >
      <T>Share with guest</T>
    </Button>
  ) : null;
}

export function BotsSettingsRow() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const router = useRouter();
  const { scope, connectedEnvironments, environments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthOrchestrationOperateScope);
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
      !writable.has(project.environmentId)
    )
      return [];
    return [
      {
        key: scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
        label: `${project.title} · ${host.label}`,
        project,
        config: host.serverConfig,
      },
    ];
  });
  const bots = useProfileThreads(useSteadyThreadShells()).filter(
    (thread) =>
      thread.archivedAt === null &&
      avatars.some((avatar) => thread.title.startsWith(prefix(avatar))) &&
      matchesScheduledTaskScope(scope, thread.environmentId, thread.projectId),
  );
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("🤖");
  const [instructions, setInstructions] = useState("");
  const [destination, setDestination] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useOrchestrationCommand(threadEnvironment.create);
  const setAutoSettle = useOrchestrationCommand(threadEnvironment.setAutoSettle);
  const selected = destinations.find((item) => item.key === destination);

  async function createBot() {
    if (pending || !selected || !name.trim()) return;
    const { project, config } = selected;
    const { environmentId } = project;
    const { settings } = resolveProjectSettings(config.settings, project.id, project);
    const modelSelection =
      settings.defaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(
        appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.providers ?? [],
        config.settings,
        project.id,
      );
    if (!modelSelection) {
      setError(gt`Choose a default model for this project first.`);
      return;
    }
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
      const result = await setAutoSettle({ environmentId, input: { threadId, enabled: false } });
      if (!AsyncResult.isSuccess(result)) {
        setError(
          gt`Bot created. Choose Mark as long-running in the thread menu to prevent automatic settlement.`,
        );
        return;
      }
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
                onValueChange={(value) => setDestination(value ?? "")}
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
                  setInstructions("");
                  setError(null);
                }}
              >
                <T>Cancel</T>
              </Button>
              <Button type="submit" size="sm" disabled={!selected || !name.trim() || pending}>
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
      {bots.map((bot) => {
        const ref = scopeThreadRef(bot.environmentId, bot.id);
        const host = environments.find((env) => env.environmentId === bot.environmentId);
        const project = projects.find(
          (item) => item.environmentId === bot.environmentId && item.id === bot.projectId,
        );
        return (
          <div
            key={scopedThreadKey(ref)}
            className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3"
          >
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(ref)}
              className="min-w-0 flex-1"
            >
              <div className="truncate text-sm font-medium hover:underline">{bot.title}</div>
              <div className="truncate text-xs text-muted-foreground">
                {[
                  project?.title,
                  host?.label,
                  host?.connection.phase !== "connected" ? gt`Offline` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </Link>
            {host?.connection.phase === "connected" && (
              <>
                <Link
                  className="text-xs text-muted-foreground hover:underline"
                  to="/settings/scheduled-tasks"
                  search={{ environmentId: bot.environmentId }}
                >
                  <T>Scheduled tasks</T>
                </Link>
                <BotShare threadRef={ref} />
              </>
            )}
          </div>
        );
      })}
      {bots.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          <T>
            Choose the bot thread as the destination for recurring work. Remove its avatar and Bot
            prefix to hide it here.
          </T>
        </p>
      )}
    </SettingsRow>
  );
}
