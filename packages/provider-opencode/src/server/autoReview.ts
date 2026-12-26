import { isRuntimeModeAbove } from "@t3tools/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

// Permission resources can be patterns or summaries. Require the tool's full input too, with
// no working-directory, environment or execution overrides the reviewer wouldn't see.
export function exactAutoShellCommand(
  policy: ProviderAdapterV2RuntimePolicy | undefined,
  action: string,
  resources: readonly string[],
  tool: { readonly name: string; readonly input: Record<string, unknown> } | undefined,
) {
  return (
    policy?.runtimeMode === "auto" &&
    policy.interactionMode === "default" &&
    policy.approvalPolicy === undefined &&
    !isRuntimeModeAbove("auto", policy.maxRuntimeMode) &&
    (action === "shell" || action === "bash") &&
    tool?.name === action &&
    resources.length === 1 &&
    resources[0] === tool.input["command"] &&
    Object.keys(tool.input).every(
      (key) => key === "command" || key === "description" || key === "timeout",
    )
  );
}
