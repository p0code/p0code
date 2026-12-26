import type { ResolvedDeployTarget } from "@t3tools/client-runtime/state/deploy";
import type { DeployEnvironment, DeployTargetKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId } from "react";

// Docker, p0server, SSH and an existing Dokploy app always update the selected app.
// Only Dokploy's create-on-demand target provisions separate apps for the two modes.
export function deploymentMode({
  mapping,
  account,
}: Pick<ResolvedDeployTarget, "mapping" | "account">) {
  return deploymentModeFor(account?.pluginId, mapping.targetKind, mapping.targetId);
}

export function deploymentModeFor(
  pluginId: string | undefined,
  kind: DeployTargetKind,
  id: string,
) {
  if (pluginId === "chatgpt-sites" || pluginId === "claude-artifacts") return "single";
  if (kind !== "docker-app") return kind;
  return pluginId === "dokploy" && id === "p0code:create" ? "dokploy" : "single";
}

export function DeployDestination({
  target,
  value,
  onChange,
  disabled,
  saveDefault = false,
}: {
  readonly target: ResolvedDeployTarget;
  readonly value: DeployEnvironment;
  readonly onChange: (value: DeployEnvironment) => void;
  readonly disabled: boolean;
  readonly saveDefault?: boolean;
}) {
  const gt = useGT();
  const name = useId();
  const mode = deploymentMode(target);
  if (mode === "single") {
    return (
      <p className="text-xs text-muted-foreground">{gt`Deploying updates this app directly. There is no separate preview.`}</p>
    );
  }
  const hint =
    mode === "worker"
      ? gt`Both configurations update the same Worker. Preview uses the preview settings in Wrangler.`
      : mode === "pages"
        ? gt`Cloudflare Pages uses the Git branch to decide what goes live. An explicit branch overrides this choice.`
        : mode === "dokploy"
          ? gt`Preview uses a separate app with a -preview suffix. Production updates the main app.`
          : null;
  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled}>
      <legend className="text-sm font-medium">
        {saveDefault ? gt`Default for new deployments` : gt`For this deployment only`}
      </legend>
      <div className="grid gap-2 @min-[28rem]:grid-cols-2">
        {(["preview", "production"] as const).map((option) => (
          <label
            key={option}
            className="flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 has-checked:border-primary/65 has-checked:bg-primary/5 has-disabled:cursor-default has-disabled:opacity-65"
          >
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              className="mt-1 size-3.5 shrink-0 accent-primary"
            />
            <span className="text-sm font-medium">
              {option === "preview" ? gt`Preview` : gt`Production`}
              {mode === "vercel-project" && (
                <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                  {option === "preview"
                    ? gt`Get a test URL. Your live site stays the same.`
                    : gt`Publish to your live domains.`}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </fieldset>
  );
}
