import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const cloudAgentList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cloud-agents:list",
  tag: WS_METHODS.cloudAgentsList,
});

export const cloudAgentLaunch = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cloud-agents:launch",
  tag: WS_METHODS.cloudAgentsLaunch,
});

export const cloudAgentGet = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cloud-agents:get",
  tag: WS_METHODS.cloudAgentsGet,
});

export const cloudAgentFollowUp = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:cloud-agents:follow-up",
  tag: WS_METHODS.cloudAgentsFollowUp,
});
