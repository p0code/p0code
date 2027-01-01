import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  BridgeError,
  ENVIRONMENT_NOT_IN_PROFILE,
  EnvironmentAuthorizationError,
  type EnvironmentId,
  isEnvironmentAllowedInActiveProfile,
  resolveActiveAccountProfile,
} from "@t3tools/contracts";
import { addEnvironmentToProfiles } from "@t3tools/shared/accountProfiles";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";

import { connectPairing as connectPairingAtom, reachesEnvironment } from "~/connection/onboarding";
import { ensureLocalApi } from "~/localApi";
import { readEnvironment } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import { toastManager } from "../ui/toast";
import { m } from "~/i18n/messages";
import type { AddableMachine } from "~/state/addableMachines";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

function deniedByProfile(failure: unknown) {
  return failure instanceof Error && failure.message === ENVIRONMENT_NOT_IN_PROFILE;
}

const isBridgeError = Schema.is(BridgeError);

function rejectedDeviceSignIn(error: unknown) {
  return (
    isBridgeError(error) &&
    (error.reason === "pairing_sign_in_rejected" ||
      // Bridges before the typed refusal only supply this message.
      error.message ===
        "T3 Connect rejected this sign-in for automatic pairing. Choose Pair with code and enter a code from the other machine.")
  );
}

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export type ConnectMachineResult =
  | { readonly type: "connected" | "cancelled" }
  /** The user has to enter a pairing code. `message` says why, when there is something to say. */
  | { readonly type: "needs-code"; readonly message: string | null };

/**
 * Connects a discovered machine without a typed code where possible: T3 Connect fetches one for
 * its own machines; for a relay machine a full-access link does, else the relay account's opt-in.
 */
export function useConnectMachine({
  relayEnvironmentId,
  bridgeEnvironmentId,
}: {
  readonly relayEnvironmentId: EnvironmentId | null;
  readonly bridgeEnvironmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const requestConnectCode = useAtomCommand(serverEnvironment.t3ConnectPair, {
    reportFailure: false,
  });
  const requestLinkedCode = useAtomCommand(peerLinkEnvironment.pairClient, {
    reportFailure: false,
  });
  const requestRelayCode = useAtomCommand(serverEnvironment.relayPairPeer, {
    reportFailure: false,
  });
  const saveSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const reaches = useAtomCommand(reachesEnvironment, { reportFailure: false });
  const readRelay = useAtomCommand(serverEnvironment.readRelayStatus, { reportFailure: false });

  // The bridge can list machines using an OAuth sign-in that the relay won't exchange
  // for a pairing session. Only use addresses from a separately authorized route.
  const recoverPairing = async (
    via: EnvironmentId,
    environmentId: EnvironmentId,
    isCurrent: () => boolean,
  ) => {
    const reachable = async (hosts: readonly string[]) => {
      // Bound concurrent descriptor reads as in relay discovery. One offline machine
      // shouldn't add a full timeout to each later candidate.
      const batchSize = 8;
      for (let i = 0; i < hosts.length && isCurrent(); i += batchSize) {
        const batch = hosts.slice(i, i + batchSize);
        const results = await Promise.all(batch.map((host) => reaches({ host, environmentId })));
        const host = batch.find((_, index) => {
          const result = results[index];
          return result?._tag === "Success" && result.value;
        });
        if (host) return host;
      }
      return null;
    };
    const linked = await requestLinkedCode({ environmentId: via, input: { environmentId } });
    if (!isCurrent()) return null;
    if (linked._tag === "Failure" && deniedByProfile(squashAtomCommandFailure(linked)))
      return "profile-blocked";
    if (
      linked._tag === "Success" &&
      linked.value.type === "credential" &&
      linked.value.environmentId === environmentId
    ) {
      const host = await reachable(linked.value.urls);
      if (host) return { host, pairingCode: linked.value.credential };
    }
    // Settings can connect directly, or the user can click before relay discovery completes.
    if (relayEnvironmentId !== via || !isCurrent()) return null;
    const status = await readRelay({ environmentId: via, input: {} });
    if (status._tag !== "Success") return null;
    const {
      connected,
      linked: enrolled,
      tlsModeChanged,
      pairablePeerOrigins,
      accountName,
      slug,
    } = status.value;
    if (
      !connected ||
      !enrolled ||
      tlsModeChanged ||
      !accountName ||
      !slug ||
      !pairablePeerOrigins?.length
    )
      return null;
    const host = await reachable(pairablePeerOrigins);
    if (!host || !isCurrent()) return null;
    const paired = await requestRelayCode({
      environmentId: via,
      input: { environmentId, host, workspace: { accountName, slug } },
    });
    if (paired._tag === "Failure")
      return deniedByProfile(squashAtomCommandFailure(paired)) ? "profile-blocked" : null;
    return paired.value.host === host ? paired.value : null;
  };

  const profileBlocked = (): ConnectMachineResult => {
    toastManager.add({
      type: "warning",
      title: gt`Could not connect`,
      description: gt`This machine is outside the active profile. Switch to a profile that includes it, then retry.`,
    });
    return { type: "cancelled" };
  };

  const failureText = (failure: unknown) =>
    failure instanceof Error
      ? (thrownErrorMessage(failure, m) ?? failure.message)
      : gt`Automatic pairing failed. Retry or use a pairing code from the other machine.`;

  /** `isCurrent` turning false leaves an issued code unused. */
  return async (
    machine: AddableMachine,
    isCurrent: () => boolean = () => true,
  ): Promise<ConnectMachineResult> => {
    const viaConnect = machine.source === "t3-connect";
    const via = viaConnect ? bridgeEnvironmentId : relayEnvironmentId;
    if (via === null) return { type: "needs-code", message: null };
    // The host checks profile membership before issuing a code. The usual new-machine
    // prompt runs after saving a connection, which is too late for these machines.
    const settings = readEnvironment(via)?.serverConfig?.settings;
    if (settings && !isEnvironmentAllowedInActiveProfile(settings, machine.environmentId)) {
      const profile = resolveActiveAccountProfile(settings);
      if (!profile || !readEnvironmentScope(via, AuthSettingsWriteScope)) return profileBlocked();
      const confirmed = await ensureLocalApi().dialogs.confirm(
        gt`Add ${{ machine: machine.label ?? machine.host }} to “${{ profile: profile.name }}” and connect? This profile will show the machine’s projects and threads.`,
      );
      if (!confirmed || !isCurrent()) return { type: "cancelled" };
      const latest = readEnvironment(via)?.serverConfig?.settings;
      if (!latest || latest.activeAccountProfileId !== profile.id) return profileBlocked();
      if (!isEnvironmentAllowedInActiveProfile(latest, machine.environmentId)) {
        const accountProfiles = addEnvironmentToProfiles(
          latest.accountProfiles,
          [profile.id],
          machine.environmentId,
        );
        const saved = await saveSettings({
          environmentId: via,
          input: { patch: { accountProfiles } },
        });
        if (!isCurrent()) return { type: "cancelled" };
        if (saved._tag === "Failure") {
          if (!isAtomCommandInterrupted(saved)) {
            toastManager.add({
              type: "error",
              title: gt`Setting not saved`,
              description: failureText(squashAtomCommandFailure(saved)),
            });
          }
          return { type: "cancelled" };
        }
        if (
          readEnvironment(via)?.serverConfig?.settings.activeAccountProfileId !== profile.id ||
          !isEnvironmentAllowedInActiveProfile(
            { ...saved.value, activeAccountProfileId: profile.id },
            machine.environmentId,
          )
        )
          return profileBlocked();
      }
    }
    const request = { environmentId: via, input: { environmentId: machine.environmentId } };
    let code: { readonly host: string; readonly pairingCode: string };
    if (viaConnect) {
      const issued = await requestConnectCode(request);
      if (!isCurrent()) return { type: "cancelled" };
      if (issued._tag === "Failure") {
        if (isAtomCommandInterrupted(issued)) return { type: "cancelled" };
        const failure = squashAtomCommandFailure(issued);
        const recovered = rejectedDeviceSignIn(failure)
          ? await recoverPairing(via, machine.environmentId, isCurrent)
          : null;
        if (!isCurrent()) return { type: "cancelled" };
        if (recovered === "profile-blocked") return profileBlocked();
        if (!recovered) return { type: "needs-code", message: failureText(failure) };
        code = recovered;
      } else code = issued.value;
    } else {
      // Fails when this environment holds no link to that machine, which is not an error here.
      const linked = await requestLinkedCode(request);
      if (!isCurrent()) return { type: "cancelled" };
      if (linked._tag === "Failure" && deniedByProfile(squashAtomCommandFailure(linked)))
        return profileBlocked();
      if (linked._tag === "Success" && linked.value.type === "credential") {
        code = { host: machine.host, pairingCode: linked.value.credential };
      } else {
        const issued = await requestRelayCode({
          environmentId: via,
          input: { environmentId: machine.environmentId, host: machine.host },
        });
        if (issued._tag === "Failure") {
          if (!isCurrent() || isAtomCommandInterrupted(issued)) return { type: "cancelled" };
          const failure = squashAtomCommandFailure(issued);
          if (deniedByProfile(failure)) return profileBlocked();
          return {
            type: "needs-code",
            message: isAuthorizationError(failure)
              ? failureText(failure)
              : gt`Enter a pairing code or check Settings → Sharing & access → Self-hosted relay → Allow account pairing on the other machine.`,
          };
        }
        code = issued.value;
      }
    }
    if (!isCurrent()) return { type: "cancelled" };
    const result = await connectPairing({
      host: code.host,
      pairingCode: code.pairingCode,
      expectedEnvironmentId: machine.environmentId,
    });
    if (result._tag === "Success") return { type: "connected" };
    return {
      type: "needs-code",
      message: isAtomCommandInterrupted(result)
        ? null
        : failureText(squashAtomCommandFailure(result)),
    };
  };
}
