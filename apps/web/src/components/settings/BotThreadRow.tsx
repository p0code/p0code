import { useAtomValue } from "@effect/atom-react";
import { botIdentity } from "../botTitles";
import { BotAvatar } from "../BotAvatar";
import { useSettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthProvidersManageScope } from "@t3tools/contracts";
import type { AccountProfile, ServerSettings, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { useSidebarPendingFileDropStore } from "~/sidebarPendingFileDropStore";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { canShareWithGuestAtom } from "../chat/guestShareAvailability";
import { openThreadKeysDialog } from "../chat/threadKeysDialogState";
import { openGuestShareDialog } from "../chat/guestShareDialogState";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

type BotSettings = ServerSettings["botThreads"][ThreadId];

export function BotThreadRow({
  bot,
  pinBot,
  registration,
  supportsCaptains,
  profiles,
  profile,
  host,
  project,
  canOperate,
  canManage,
  connected,
  titlePrefix,
}: {
  bot: EnvironmentThreadShell;
  pinBot: (ref: ScopedThreadRef) => Promise<boolean>;
  registration: BotSettings | undefined;
  supportsCaptains: boolean;
  profiles: ReadonlyArray<AccountProfile>;
  profile: AccountProfile | undefined;
  host: string | undefined;
  project: string | undefined;
  canOperate: boolean;
  canManage: boolean;
  connected: boolean;
  titlePrefix: string | undefined;
}) {
  const gt = useGT();
  const router = useRouter();
  const { environmentId, id: threadId } = bot;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const identity = botIdentity(bot.title);
  const rowId = `bot-${scopedThreadKey(threadRef)}`;
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(rowId);
  const targetId = useSettingsSearchTargetId();
  const [expanded, setExpanded] = useState(targetId === rowId);
  const target = {
    to: "/$environmentId/$threadId" as const,
    params: buildThreadRouteParams(threadRef),
  };
  const canManageKeys = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canShare = useAtomValue(canShareWithGuestAtom(environmentId));
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const attachment = useRef<HTMLInputElement>(null);
  const update = useAtomCommand(serverEnvironment.updateSettings, "Update bot settings");
  const rename = useOrchestrationCommand(threadEnvironment.updateMetadata);

  async function save(value: BotSettings | null) {
    if (!canManage || saving) return;
    setSaving(true);
    return saveSettings(value).finally(() => setSaving(false));
  }

  async function saveSettings(value: BotSettings | null) {
    // A retained prefix would turn a removed bot back into a legacy bot.
    if (value === null && titlePrefix) {
      const title = bot.title.slice(titlePrefix.length).trim() || gt`Untitled`;
      if (!AsyncResult.isSuccess(await rename({ environmentId, input: { threadId, title } })))
        return;
    }
    const result = await update({
      environmentId,
      input: { patch: { botThreads: { [threadId]: value } } },
    });
    // Preserve the user's existing pin order and later choices to unpin.
    if (!registration && value && bot.pinnedAt == null && AsyncResult.isSuccess(result)) {
      await pinBot(threadRef);
    }
  }

  async function openThread() {
    const path = router.buildLocation(target).pathname;
    await router.navigate(target);
    return router.state.location.pathname === path;
  }

  async function stage(files: File[], text = "") {
    if (!canOperate || (!files.length && !text) || !(await openThread())) return;
    if (files.length) {
      useSidebarPendingFileDropStore.getState().queuePendingFileDrop({ threadRef, files });
    } else {
      const draft = readComposerDraftPrompt(threadRef);
      useComposerDraftStore.getState().setPrompt(threadRef, draft ? draft + "\n" + text : text);
    }
  }

  return (
    <div
      ref={targetRef}
      id={rowId}
      tabIndex={-1}
      className="mt-3 space-y-2 rounded-lg border border-border/60 p-3 data-[dragging=true]:border-primary data-[dragging=true]:bg-primary/10"
      data-dragging={dragging}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = canOperate ? "copy" : "none";
        setDragging(canOperate);
      }}
      onDragLeave={(event) => {
        if (!(
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
        ))
          setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        const data = event.dataTransfer;
        void stage(
          Array.from(data.files),
          data.getData("text/plain") || data.getData("text/uri-list"),
        );
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Link {...target} className="flex min-w-0 flex-1 items-center gap-2">
          <BotAvatar avatar={identity.avatar} captain={registration?.captain} />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium hover:underline">{identity.name}</div>
            <div className="truncate text-xs text-muted-foreground">
              {[
                registration?.captain ? gt`Captain` : null,
                profile?.name,
                bot.modelSelection.model,
                project,
                host,
                !connected ? gt`Offline` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
        </Link>
        {canOperate && (
          <>
            <input
              hidden
              type="file"
              multiple
              ref={attachment}
              onChange={(event) => {
                void stage(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = "";
              }}
            />
            <Button size="sm" variant="outline" onClick={() => attachment.current?.click()}>
              <T>Attach files</T>
            </Button>
          </>
        )}
      </div>
      {connected && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <Link
            className="hover:underline"
            to="/settings/scheduled-tasks"
            search={{ environmentId }}
          >
            <T>Scheduled tasks</T>
          </Link>
          {canManageKeys && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openThreadKeysDialog(threadRef, bot.title)}
            >
              <T>Thread keys</T>
            </Button>
          )}
          {canShare && (
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (await openThread()) openGuestShareDialog(threadRef);
              }}
            >
              <T>Share with guest</T>
            </Button>
          )}
          {canManage && supportsCaptains && !registration?.captain && (
            <Button
              size="sm"
              variant="outline"
              aria-label={gt`Make captain` + " · " + identity.name}
              disabled={saving}
              onClick={() =>
                void save({
                  profileId: profile?.id ?? null,
                  ...registration,
                  captain: true,
                  allowMessages: false,
                })
              }
            >
              <T>Make captain</T>
            </Button>
          )}
        </div>
      )}
      {canManage && registration && (
        <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary className="cursor-pointer text-xs font-medium">
            <T>Manage thread</T>
          </summary>
          <div className="mt-2 space-y-2 text-sm">
            {profiles.length > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <T>Profile</T>
                <Select
                  value={profile?.id ?? null}
                  disabled={saving}
                  onValueChange={(profileId) => {
                    if (profileId && profileId !== profile?.id)
                      void save({ ...registration, profileId, allowMessages: false });
                  }}
                >
                  <SelectTrigger aria-label={gt`Move to profile`}>
                    <SelectValue>{profile?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {profiles.map((item) => (
                      <SelectItem
                        key={item.id}
                        value={item.id}
                        disabled={
                          item.linkedEnvironmentIds.length > 0 &&
                          !item.linkedEnvironmentIds.includes(environmentId)
                        }
                      >
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="basis-full text-xs text-muted-foreground">
                  <T>
                    Moving keeps the project and history and turns off messages between assistants.
                  </T>
                </p>
              </div>
            )}
            <label className="flex items-center justify-between gap-2">
              <T>Allow messages between assistants</T>
              <Switch
                checked={registration.allowMessages}
                disabled={saving}
                onCheckedChange={(allowMessages) => void save({ ...registration, allowMessages })}
              />
            </label>
            <p className="text-xs text-muted-foreground">
              <T>Both assistants must opt in on the same machine and profile.</T>
            </p>
            <Button size="sm" variant="outline" disabled={saving} onClick={() => void save(null)}>
              <T>Keep as regular thread</T>
            </Button>
          </div>
        </details>
      )}
    </div>
  );
}
