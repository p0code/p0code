import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthorizationError, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";

import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { m } from "~/i18n/messages";
import type { AddableMachine } from "~/state/addableMachines";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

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
    const request = { environmentId: via, input: { environmentId: machine.environmentId } };
    let code: { readonly host: string; readonly pairingCode: string };
    if (viaConnect) {
      const issued = await requestConnectCode(request);
      if (issued._tag === "Failure") {
        return {
          type: "needs-code",
          message: isAtomCommandInterrupted(issued)
            ? null
            : failureText(squashAtomCommandFailure(issued)),
        };
      }
      code = issued.value;
    } else {
      // Fails when this environment holds no link to that machine, which is not an error here.
      const linked = await requestLinkedCode(request);
      if (!isCurrent()) return { type: "cancelled" };
      if (linked._tag === "Success" && linked.value.type === "credential") {
        code = { host: machine.host, pairingCode: linked.value.credential };
      } else {
        const issued = await requestRelayCode({
          environmentId: via,
          input: { environmentId: machine.environmentId, host: machine.host },
        });
        if (issued._tag === "Failure") {
          if (isAtomCommandInterrupted(issued)) return { type: "needs-code", message: null };
          const failure = squashAtomCommandFailure(issued);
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
