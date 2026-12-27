import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  type AcpRegistrySession,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { Menu } from "../../../components/ui/Menu";
import { RefreshControl } from "../../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useProjects } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOpenWorkspaceDetail } from "../../layout/useOpenWorkspaceDetail";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import {
  acpSessionFailure,
  acpSessionText,
  canImportAcpSession,
  createAcpSessionList,
  needsAcpSessionImport,
} from "./acpSessionList";

/** Conversations an agent keeps itself, which can continue as threads. */
export function SettingsProviderSessionsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const gt = useGT();
  const { environmentId, instanceId } = route.params;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const online = environment?.connection.phase === "connected";
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const provider = providers?.find((entry) => entry.instanceId === instanceId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];
  return (
    <SettingsScreen title={gt`Native sessions`}>
      {!online || provider === undefined || project === undefined ? (
        <SessionsPage>
          <Text className="px-2 text-base text-foreground-muted">
            {online && provider !== undefined
              ? gt`Add a project before importing sessions.`
              : gt`Connect an environment to change its settings.`}
          </Text>
        </SessionsPage>
      ) : (
        <SessionList
          key={project.id}
          environmentId={environmentId}
          environmentLabel={environment.label}
          provider={provider}
          projectId={project.id}
          picker={
            projects.length < 2 ? null : (
              <SettingsSection>
                <View className="min-h-14 flex-row items-center justify-between gap-3 px-4 py-2">
                  <Text textRole="body" className="text-foreground">
                    {gt`Project`}
                  </Text>
                  <Menu
                    className="shrink"
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel={`${gt`Project`}, ${project.title}`}
                    title={gt`Project`}
                    actions={projects.map(({ id, title }) => ({
                      id,
                      title,
                      state: id === project.id ? ("on" as const) : ("off" as const),
                    }))}
                    onPressAction={({ nativeEvent }) =>
                      setProjectId(projects.find(({ id }) => id === nativeEvent.event)?.id ?? null)
                    }
                  >
                    <ControlPill variant="pill" label={project.title} />
                  </Menu>
                </View>
              </SettingsSection>
            )
          }
        />
      )}
    </SettingsScreen>
  );
}

function SessionsPage(props: {
  readonly refresh?: { readonly refreshing: boolean; readonly onRefresh: () => void };
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      refreshControl={props.refresh ? <RefreshControl {...props.refresh} /> : undefined}
    >
      {props.children}
    </ScreenScrollView>
  );
}

function SessionList(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly projectId: ProjectId;
  readonly picker: ReactNode;
}) {
  const { environmentId, provider, projectId } = props;
  const gt = useGT();
  const m = useMessages();
  const openDetail = useOpenWorkspaceDetail();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const options = { reportFailure: false, reportDefect: false };
  const listSessions = useAtomCommand(serverEnvironment.listAcpRegistrySessions, options);
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, options);
  const deleteSession = useAtomCommand(serverEnvironment.deleteAcpRegistrySession, options);
  const [list] = useState(() =>
    createAcpSessionList({ environmentId, instanceId: provider.instanceId, projectId }),
  );
  const { sessions, nextCursor, loaded, loading, failure, importingId, deletingId } =
    useSyncExternalStore(list.subscribe, list.getState);
  const problem = failure === null ? null : acpSessionFailure(failure, m);
  const load = (cursor?: string) => void list.load(listSessions, cursor);
  const loadFirst = useEffectEvent(() => load());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opening the page is the request, and listing starts the agent on the environment.
  useEffect(() => loadFirst(), []);
  const open = (threadId: ThreadId) =>
    openDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(threadId) },
    });
  const importOne = async (session: AcpRegistrySession) => {
    const result = await list.importSession(session, importSession);
    const reason = result === null ? null : acpSessionFailure(result, m);
    if (reason !== null) Dialog.alert(gt`Could not import ACP session`, reason);
  };
  const deleteOne = (session: AcpRegistrySession) =>
    Dialog.confirm({
      title: gt`Delete this session?`,
      message: gt`“${{ name: acpSessionText(session, m).name }}” is permanently deleted from ${{ environment: props.environmentLabel }}.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => {
        void list.deleteSession(session, deleteSession).then((result) => {
          const reason = result === null ? null : acpSessionFailure(result, m);
          if (reason !== null) Dialog.alert(gt`Could not delete ACP session`, reason);
        });
      },
    });
  return (
    <SessionsPage refresh={{ refreshing: loading && loaded, onRefresh: () => load() }}>
      {props.picker}
      <SettingsSection>
        {problem === null ? null : (
          <>
            <View accessibilityRole="alert" className="gap-1 px-4 py-3">
              <Text textRole="body" className="text-danger-foreground">
                {gt`Could not list ACP sessions`}
              </Text>
              <Text selectable textRole="footnote" className="text-foreground-muted">
                {problem}
              </Text>
            </View>
            <ListActionRow icon="arrow.clockwise" label={gt`Try again`} onPress={() => load()} />
          </>
        )}
        {sessions.length > 0 || (problem !== null && !loaded) ? null : (
          <Text className="p-4 text-foreground-muted">
            {loaded ? gt`No sessions in this project.` : gt`Loading…`}
          </Text>
        )}
        {sessions.map((session, index) => (
          <SessionRow
            key={session.sessionId}
            session={session}
            divider={index > 0 || problem !== null}
            busy={importingId === session.sessionId || deletingId === session.sessionId}
            canImport={canOperate && canImportAcpSession(provider) && importingId === null}
            canDelete={
              canOperate &&
              provider.nativeSessions?.canDelete === true &&
              session.importedThreadId === null &&
              deletingId === null
            }
            onImport={() => void importOne(session)}
            onOpen={open}
            onDelete={() => deleteOne(session)}
          />
        ))}
        {nextCursor === null ? null : (
          <ListActionRow
            icon="arrow.down.circle"
            label={gt`Load more`}
            loading={loading}
            onPress={() => load(nextCursor)}
          />
        )}
      </SettingsSection>
    </SessionsPage>
  );
}

function SessionRow(props: {
  readonly session: AcpRegistrySession;
  readonly divider: boolean;
  readonly busy: boolean;
  readonly canImport: boolean;
  readonly canDelete: boolean;
  readonly onImport: () => void;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { session, busy } = props;
  const { name, line } = acpSessionText(session, m);
  const threadId = session.importedThreadId;
  const needsImport = needsAcpSessionImport(session);
  const label = needsImport
    ? gt({ context: "verb" })`Import`
    : gt({ context: "verb, opens a link" })`Open`;
  return (
    <View
      className={
        props.divider
          ? "min-h-16 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
          : "min-h-16 flex-row items-center gap-3 px-4 py-3"
      }
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {name}
        </Text>
        <Text
          textRole="footnote"
          className="text-foreground-muted"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {line}
        </Text>
      </View>
      {busy ? (
        <View accessibilityLabel={gt`Loading…`} className="size-11 items-center justify-center">
          <AppActivityIndicator colorClassName="accent-icon" />
        </View>
      ) : (
        <ControlPill
          variant="pill"
          label={label}
          accessibilityLabel={`${label}, ${name}`}
          disabled={needsImport && !props.canImport}
          onPress={() => {
            if (needsImport) props.onImport();
            else if (threadId !== null) props.onOpen(threadId);
          }}
        />
      )}
      {props.canDelete && !busy ? (
        <ControlPill
          icon="trash"
          accessibilityLabel={`${gt({ context: "verb, deletes a session" })`Delete`}, ${name}`}
          onPress={props.onDelete}
        />
      ) : null}
    </View>
  );
}
