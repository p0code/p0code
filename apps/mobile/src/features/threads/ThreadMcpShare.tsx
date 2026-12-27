import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthClientSession,
  type AuthMcpClientAccess,
  AuthOrchestrationOperateScope,
  AuthRelayReadScope,
  type EnvironmentId,
  mcpClientScopes,
} from "@t3tools/contracts";
import { relayWorking } from "@t3tools/shared/relaySetup";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { type Dispatch, type SetStateAction, useState } from "react";
import { Share, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  environmentSession,
  sessionHasScope,
  useEnvironmentScope,
  usePreparedConnection,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { isMcpApprovalFor, shareableMcpUrl } from "@t3tools/client-runtime/state/guest-share";
import {
  type RuntimeModeChoice,
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "./thread-settings-options";

const COPY_FEEDBACK_DURATION_MS = 1200;
/** Every agent sign-in session, including linked environments, has this subject. */
const MCP_CLIENT_SUBJECT = "mcp-client";

const READ_ONLY_CHOICE = {
  access: "read-only",
  label: msg("Read only"),
  description: msg("Read projects and threads. Cannot start, message or change anything."),
} as const;

/** Held by the sheet, so switching to the guest link and back keeps a code that is still live. */
export type McpApprovalState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | {
      readonly status: "created";
      readonly id: string;
      readonly code: string;
      readonly access: AuthMcpClientAccess;
      readonly expiresAtMs: number;
    }
  | { readonly status: "failed"; readonly message: string };

export function ThreadMcpShare({
  environmentId,
  approval,
  setApproval,
}: {
  readonly environmentId: EnvironmentId;
  readonly approval: McpApprovalState;
  readonly setApproval: Dispatch<SetStateAction<McpApprovalState>>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useEnvironmentServerConfig(environmentId);
  const { presentation } = useEnvironmentPresentation(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const relay = useEnvironmentQuery(
    canReadRelay && config?.environment.capabilities.selfRelay === true
      ? serverEnvironment.relayStatus({ environmentId, input: {} })
      : null,
  );
  const relayStatus = relay.data;
  const mcpUrl = shareableMcpUrl({
    relayOrigin:
      relayStatus !== null && relayWorking(relayStatus) ? relayStatus.publicOrigin : null,
    connectedHttpBaseUrl: prepared?.httpBaseUrl ?? null,
    entry: presentation?.entry ?? null,
  });
  const loading = config === null || (relay.isPending && relayStatus === null);

  const share = (url: string) => {
    // This goes to an agent, so it stays English. It never carries the approval code.
    const message = `Create a custom connector for the MCP server ${url}. It signs in with OAuth.`;
    Share.share({ message }).catch((cause: unknown) => {
      console.error("Failed to share MCP link.", cause);
      Dialog.alert(gt`Could not share the link`, gt`Copy it instead.`);
    });
  };

  return (
    <View className="gap-5">
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          Connect Muse or another agent that supports MCP. Unlike a guest link, this covers every
          project and thread on this machine, not just this thread. The link gives no access until
          you approve the agent's sign-in.
        </T>
      </Text>
      {loading ? (
        <Text className="text-sm text-foreground-muted">
          <T>Checking for an address agents can reach…</T>
        </Text>
      ) : mcpUrl === null ? (
        <View className="gap-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            <T>
              This machine has no HTTPS address another agent can reach. Set up a self-hosted relay
              or connect through another HTTPS address.
            </T>
          </Text>
          <Button
            label={gt`Open environment settings`}
            fullWidth
            onPress={() => openSettings(navigation, "SettingsEnvironmentDetail", { environmentId })}
          />
        </View>
      ) : (
        <>
          <View className="gap-3">
            <CopyableValue value={mcpUrl} target="MCP link" />
            <Button
              label={gt`Share MCP link`}
              icon="square.and.arrow.up"
              tone="primary"
              fullWidth
              onPress={() => share(mcpUrl)}
            />
            <Text className="px-1 text-xs text-foreground-muted">
              <T>
                Add it to the agent as a remote MCP server with OAuth. A Tailscale or other private
                address only works for agents on the same network.
              </T>
            </Text>
          </View>
          <ApprovalCode
            environmentId={environmentId}
            approval={approval}
            setApproval={setApproval}
          />
        </>
      )}
      <ConnectedAgents environmentId={environmentId} />
    </View>
  );
}

function ApprovalCode({
  environmentId,
  approval,
  setApproval,
}: {
  readonly environmentId: EnvironmentId;
  readonly approval: McpApprovalState;
  readonly setApproval: Dispatch<SetStateAction<McpApprovalState>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useEnvironmentServerConfig(environmentId);
  const canManageAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const createCode = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const revokeCode = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const [access, setAccess] = useState<AuthMcpClientAccess>("read-only");
  const [revoking, setRevoking] = useState(false);
  const expired = useDeadlinePassed(approval.status === "created" ? approval.expiresAtMs : null);
  const policy = config?.managedPolicy;
  const blocked =
    managedCapabilityDenial(policy, "remoteClients", m) ??
    (!canManageAccess
      ? gt`This phone cannot approve agents because it lacks the Manage access permission. Create a code in Settings → Sharing & access on the host, or pair this phone again with full access.`
      : config?.environment.capabilities.mcpApprovalCodes !== true
        ? gt`This machine runs an older p0code that cannot limit a sign-in code to one agent. Update it, then try again.`
        : null);

  // A phone can hand out only what its own session holds; the host checks the same.
  const scopeDenial = (level: AuthMcpClientAccess) =>
    mcpClientScopes(level).every((scope) => sessionHasScope(session, scope))
      ? undefined
      : gt`This phone does not hold every permission of this level.`;
  const modes: ReadonlyArray<RuntimeModeChoice> = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    [policy],
    m,
  );
  const choices = [
    { ...READ_ONLY_CHOICE, disabledReason: scopeDenial("read-only") },
    ...modes.map((choice) => ({
      access: choice.mode,
      label: choice.label,
      description: choice.description,
      disabledReason: choice.disabledReason ?? scopeDenial(choice.mode),
    })),
  ];
  const canCreate = choices.some(
    (choice) => choice.access === access && choice.disabledReason === undefined,
  );

  const create = async () => {
    setApproval({ status: "creating" });
    const result = await createCode({ environmentId, input: { access } });
    if (result._tag !== "Success") {
      setApproval(
        isAtomCommandInterrupted(result)
          ? { status: "idle" }
          : { status: "failed", message: createFailureMessage(squashAtomCommandFailure(result)) },
      );
      return;
    }
    const issued = result.value;
    if (!isMcpApprovalFor(issued, access)) {
      const revoked = await revokeCode({ environmentId, input: { id: issued.id } });
      setApproval({
        status: "failed",
        message:
          revoked._tag === "Success"
            ? gt`The machine returned a code with different access, so it was cancelled. Update p0code there and try again.`
            : gt`The machine returned a code with different access and it could not be cancelled. Revoke it in Settings → Sharing & access on the host.`,
      });
      return;
    }
    setApproval({
      status: "created",
      id: issued.id,
      code: issued.credential,
      access,
      expiresAtMs: DateTime.toEpochMillis(issued.expiresAt),
    });
  };

  const createFailureMessage = (error: unknown): string => {
    const tag =
      typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined;
    if (tag === "EnvironmentScopeRequiredError" || tag === "EnvironmentOperationForbiddenError") {
      return gt`The machine refused: this phone may not grant that access. Choose a lower level or create the code on the host.`;
    }
    // The host's policy refusal is written for people.
    if (tag === "EnvironmentHttpForbiddenError" && error instanceof Error) return error.message;
    return gt`Could not create a code. Check that the machine is connected and try again.`;
  };

  const requestCreate = () => {
    if (access !== "full-access") return void create();
    Dialog.confirm({
      title: gt`Give this agent full access?`,
      message: gt`It can run commands, edit files and change settings on this machine without asking.`,
      confirmText: gt`Create code`,
      destructive: true,
      onConfirm: () => void create(),
    });
  };

  const cancelCode = async (id: string) => {
    setRevoking(true);
    const result = await revokeCode({ environmentId, input: { id } });
    setRevoking(false);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Could not cancel the code`,
        gt`It still works until it expires. Check the connection and try again.`,
      );
      return;
    }
    setApproval({ status: "idle" });
    // `revoked: false` means the code was gone already: spent by an agent, or expired.
    if (!result.value.revoked) {
      Dialog.alert(
        gt`The code was already used or expired`,
        gt`If an agent used it, revoke that agent under Agents with access.`,
      );
    }
  };

  if (blocked !== null) {
    return (
      <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
        {blocked}
      </Text>
    );
  }

  if (approval.status === "created" && !expired) {
    const level = choices.find((choice) => choice.access === approval.access);
    const time = new Date(approval.expiresAtMs).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    return (
      <View className="gap-3">
        <CopyableValue value={approval.code} target="approval code" />
        <Text className="px-1 text-xs text-foreground-muted">
          {gt`Approves one sign-in at ${{ level: m(level?.label ?? approval.access) }}. Works once, until ${{ time }}. Enter it on the sign-in page the agent opens, and only for a sign-in you started.`}
        </Text>
        <Button
          label={gt`Cancel code`}
          fullWidth
          loading={revoking}
          onPress={() => void cancelCode(approval.id)}
        />
      </View>
    );
  }

  return (
    <View className="gap-3">
      <ListSection
        title={gt`What can the agent do?`}
        footer={gt`The code works once and expires in 5 minutes. After it signs in, the agent keeps this access for 30 days unless you revoke it. It can never manage access or pair devices.`}
      >
        {choices.map((choice, index) => (
          <ListChoiceRow
            key={choice.access}
            label={m(choice.label)}
            description={choice.disabledReason ?? m(choice.description)}
            selected={choice.access === access}
            separated={index > 0}
            disabled={choice.disabledReason !== undefined || approval.status === "creating"}
            onPress={() => setAccess(choice.access)}
          />
        ))}
      </ListSection>
      {approval.status === "created" ? (
        <Text className="px-1 text-sm text-foreground-muted">
          <T>The code expired.</T>
        </Text>
      ) : null}
      {approval.status === "failed" ? (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {approval.message}
        </Text>
      ) : null}
      <Button
        label={approval.status === "failed" ? gt`Try again` : gt`Create approval code`}
        fullWidth
        loading={approval.status === "creating"}
        disabled={!canCreate}
        onPress={requestCreate}
      />
    </View>
  );
}

function ConnectedAgents({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canRevoke = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const changes = useEnvironmentQuery(
    canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const revokeClient = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [revokingId, setRevokingId] = useState<string | null>(null);
  if (!canRead) {
    return (
      <Text className="text-sm text-foreground-muted">
        <T>
          This phone cannot list connected agents. Review and revoke them in Settings → Sharing &
          access on the host.
        </T>
      </Text>
    );
  }
  if (changes.error !== null) {
    return (
      <View className="gap-3">
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt`Could not load connected agents. ${{ reason: changes.error }}`}
        </Text>
        <Button label={gt`Try again`} onPress={changes.refresh} />
      </View>
    );
  }
  const agents =
    changes.data?.type === "snapshot"
      ? changes.data.payload.clientSessions.filter(
          (session) => session.subject === MCP_CLIENT_SUBJECT,
        )
      : [];
  if (agents.length === 0) return null;

  const revoke = async (session: AuthClientSession) => {
    setRevokingId(session.sessionId);
    const result = await revokeClient({ environmentId, input: { sessionId: session.sessionId } });
    setRevokingId(null);
    if (result._tag !== "Success") {
      Dialog.alert(
        gt`Could not revoke access`,
        gt`The agent still has access. Check the connection and try again.`,
      );
    }
  };

  return (
    <ListSection
      title={gt`Agents with access`}
      footer={gt`Includes linked environments. Revoking ends access at once.`}
    >
      {agents.map((session) => {
        // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- session metadata, not an RPC client
        const name = session.client.label ?? gt`Unnamed agent`;
        const date = DateTime.toDate(session.expiresAt).toLocaleDateString([], {
          month: "short",
          day: "numeric",
          year: "numeric",
        });
        return (
          <View key={session.sessionId} className="flex-row items-center gap-3 px-4 py-3">
            <View className="min-w-0 flex-1 gap-0.5">
              <Text numberOfLines={1} className="font-t3-medium text-foreground">
                {name}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {session.scopes.includes(AuthOrchestrationOperateScope)
                  ? gt`Can run agents · until ${{ date }}`
                  : gt`Read only · until ${{ date }}`}
              </Text>
            </View>
            {canRevoke ? (
              <Button
                size="compact"
                tone="danger"
                label={gt`Revoke`}
                accessibilityLabel={gt`Revoke access for ${{ name }}`}
                loading={revokingId === session.sessionId}
                disabled={revokingId !== null}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Revoke access for ${{ name }}?`,
                    message: gt`It must sign in again with a new approval to reconnect.`,
                    confirmText: gt`Revoke`,
                    destructive: true,
                    onConfirm: () => void revoke(session),
                  })
                }
              />
            ) : null}
          </View>
        );
      })}
    </ListSection>
  );
}

function CopyableValue({ value, target }: { readonly value: string; readonly target: string }) {
  const gt = useGT();
  const [copiedAtMs, setCopiedAtMs] = useState<number | null>(null);
  const feedbackEnded = useDeadlinePassed(
    copiedAtMs === null ? null : copiedAtMs + COPY_FEEDBACK_DURATION_MS,
  );
  const copied = copiedAtMs !== null && !feedbackEnded;
  const copy = async () => {
    if (!(await tryCopyTextWithHaptic(value, { target }))) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
      return;
    }
    setCopiedAtMs(Date.now());
  };
  return (
    <View className="gap-3">
      <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
        <Text selectable numberOfLines={3} className="text-sm text-foreground">
          {value}
        </Text>
      </View>
      <Button
        label={copied ? gt`Copied` : target === "MCP link" ? gt`Copy MCP link` : gt`Copy code`}
        icon={copied ? "checkmark" : "doc.on.doc"}
        fullWidth
        onPress={() => void copy()}
      />
    </View>
  );
}
