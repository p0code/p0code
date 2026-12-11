import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";

import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** Takes back a steer the agent has not read yet. */
export function useRetractSteer(environmentId: EnvironmentId) {
  const retract = useAtomCommand(orchestrationEnvironment.retractSteer);
  const permitted = useAtomValue(
    orchestrationEnvironment.retractSteer.permissionAtom(environmentId),
  );
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.steerRetract === true;
  const [retracting, setRetracting] = useState(false);
  const retractSteer = async (threadId: ThreadId, messageId: MessageId) => {
    if (retracting) return;
    setRetracting(true);
    const result = await retract({ environmentId, input: { threadId, messageId } });
    setRetracting(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't take the steer back")),
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      });
      return;
    }
    if (!result.value.retracted) {
      toastManager.add({
        type: "info",
        title: m(msg("Too late to take it back")),
        description: m(msg("The agent already read this steer.")),
      });
    }
  };
  return { canRetract: permitted && supported, retracting, retractSteer };
}
