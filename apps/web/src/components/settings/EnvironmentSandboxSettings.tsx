import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import {
  AuthDeployOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ExecutionEnvironmentPlatformOs,
  isManagedSettingPath,
} from "@t3tools/contracts";
import { APP_REPOSITORY_URL } from "@t3tools/shared/appRepository";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { deployEnvironment } from "../../state/deploy";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { CodeSandboxRow } from "./CodeSandboxRow";
import { resolveProviderSandbox, type SandboxState } from "./environmentSandbox.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const SANDBOX_GUIDE_URL = `${APP_REPOSITORY_URL}/blob/main/docs/user/sandboxes.md`;
const CODEX_PREREQUISITES_URL =
  "https://developers.openai.com/codex/concepts/sandboxing#prerequisites";

const SANDBOX_COPY: Record<
  SandboxState,
  {
    readonly label: string;
    readonly description: string;
    readonly variant: "info" | "outline" | "warning" | "error";
  }
> = {
  "read-only": {
    label: msg("Read-only requested"),
    description: msg("Commands can read files but not change them. Ones you approve can do more."),
    variant: "info",
  },
  "workspace-write": {
    label: msg("Workspace write requested"),
    description: msg("Commands can change files in the workspace. Ones you approve can do more."),
    variant: "info",
  },
  "provider-sandbox": {
    label: msg("Sandbox requested"),
    description: msg("The provider sets the limits of its own sandbox."),
    variant: "info",
  },
  off: {
    label: msg("Sandbox off"),
    description: msg("Full access turns the sandbox off."),
    variant: "warning",
  },
  "provider-settings": {
    label: msg("Set in the provider"),
    description: msg(
      "p0code doesn't turn on this provider's sandbox. Configure it in the provider's own settings.",
    ),
    variant: "outline",
  },
  none: {
    label: msg("No sandbox"),
    description: msg("Only permission prompts limit this provider, and Full access has none."),
    variant: "warning",
  },
  unmanaged: {
    label: msg("Not controlled by p0code"),
    description: msg("p0code can't request or check a sandbox for this provider."),
    variant: "outline",
  },
  "platform-unsupported": {
    label: msg("No sandbox on Windows"),
    description: msg("Automatic review still runs, but files aren't isolated."),
    variant: "warning",
  },
  "cannot-start": {
    label: msg("Can't start on Windows"),
    description: msg("This mode needs a sandbox Windows doesn't have. Choose another default."),
    variant: "error",
  },
};

/** Sandboxing for one environment: what its agents get by default, and what it can host. */
export function EnvironmentSandboxSettings({
  environmentId,
  picker,
}: {
  readonly picker?: ReactNode;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const config = environment?.serverConfig;
  return (
    <SettingsSection
      id="environment-sandbox"
      headerAction={picker}
      title={gt`Sandboxing`}
      description={gt`Limits what agent commands can reach on this machine. p0code shows what it requests from each provider, but can't confirm the operating system enforced it.`}
    >
      {config && environment.connection.phase === "connected" ? (
        <SandboxRows key={environmentId} environmentId={environmentId} config={config} />
      ) : (
        <SettingsRow
          title={gt`Not connected`}
          description={gt`Connect this environment to see its sandboxing options.`}
        />
      )}
    </SettingsSection>
  );
}

function SandboxRows({
  environmentId,
  config,
}: {
  readonly environmentId: EnvironmentId;
  readonly config: EnvironmentServerConfig;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const { os } = config.environment.platform;
  const defaultMode = resolveProjectSettings(config.settings, null).settings.defaultRuntimeMode;
  const entries = providerInstanceEntriesFor(providers, config.settings, null).filter(
    (entry) => entry.enabled && entry.installed,
  );

  return (
    <>
      <DefaultModeRow environmentId={environmentId} config={config} effectiveMode={defaultMode} />
      {entries.length === 0 ? (
        <SettingsRow
          title={gt`No providers ready`}
          description={gt`Install and turn on a provider to see its sandbox support.`}
        />
      ) : (
        entries.map((entry) => (
          <ProviderSandboxRow
            key={entry.instanceId}
            entry={entry}
            os={os}
            defaultMode={defaultMode}
          />
        ))
      )}
      {config.environment.capabilities?.codeSandboxes ? (
        <CodeSandboxRow environmentId={environmentId} />
      ) : null}
      <ContainerRow environmentId={environmentId} />
    </>
  );
}

function DefaultModeRow({
  environmentId,
  config,
  effectiveMode,
}: {
  readonly environmentId: EnvironmentId;
  readonly config: EnvironmentServerConfig;
  readonly effectiveMode: keyof typeof runtimeModeConfig;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const saved = config.settings.defaultRuntimeMode;
  const policy = config.managedPolicy;
  const inertReason =
    policy && isManagedSettingPath(policy, "defaultRuntimeMode")
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : canWrite
        ? undefined
        : gt`This connection lacks permission to change settings on this environment.`;

  return (
    <SettingsRow
      title={gt`Default permissions`}
      description={gt`Sets the sandbox for new threads on this environment. Projects can override it, and existing threads keep their mode.`}
      status={
        effectiveMode === saved
          ? undefined
          : gt`Your active account profile uses ${{ mode: m(runtimeModeConfig[effectiveMode].label) }} instead.`
      }
      managed={inertReason}
      control={
        <Select
          value={saved}
          disabled={inertReason !== undefined}
          onValueChange={(mode) => {
            if (mode && mode !== saved) updateSettings({ defaultRuntimeMode: mode });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Default permissions`}>
            <SelectValue>{m(runtimeModeConfig[saved].label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {runtimeModeOptions.map((mode) => {
              const denial = managedRuntimeModeDenial(policy, mode, m);
              return (
                <SelectItem
                  key={mode}
                  value={mode}
                  disabled={denial !== undefined}
                  className="min-w-64"
                >
                  <div className="grid gap-0.5">
                    <span className="font-medium">{m(runtimeModeConfig[mode].label)}</span>
                    <span className="text-xs leading-4 text-muted-foreground">
                      {denial ?? m(runtimeModeConfig[mode].description)}
                    </span>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function ProviderSandboxRow({
  entry,
  os,
  defaultMode,
}: {
  readonly entry: ReturnType<typeof providerInstanceEntriesFor>[number];
  readonly os: ExecutionEnvironmentPlatformOs;
  readonly defaultMode: keyof typeof runtimeModeConfig;
}) {
  const gt = useGT();
  const m = useMessages();
  const { mode, state } = resolveProviderSandbox({
    driver: entry.driverKind,
    os,
    defaultMode,
    supportedRuntimeModes: entry.snapshot.supportedRuntimeModes,
  });
  const copy = SANDBOX_COPY[state];
  const showPrerequisites = entry.driverKind === "codex" && (os === "linux" || os === "windows");

  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <ProviderInstanceIcon
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            accentColor={entry.accentColor}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            className="size-4"
            iconClassName="size-4"
          />
          {entry.displayName}
        </span>
      }
      description={m(copy.description)}
      status={
        mode !== defaultMode || showPrerequisites ? (
          <>
            {mode === defaultMode ? null : (
              <p>
                {gt`Runs in ${{ mode: m(runtimeModeConfig[mode].label) }} because it doesn't support the default.`}
              </p>
            )}
            {showPrerequisites ? (
              <p>
                {os === "linux"
                  ? gt`Codex recommends installing bubblewrap on this machine.`
                  : gt`Codex needs its Windows sandbox set up on this machine.`}{" "}
                <a
                  href={CODEX_PREREQUISITES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  <T>Codex prerequisites</T>
                </a>
              </p>
            ) : null}
          </>
        ) : undefined
      }
      control={<Badge variant={copy.variant}>{m(copy.label)}</Badge>}
    />
  );
}

function ContainerRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canCheck = useEnvironmentScope(environmentId, AuthDeployOperateScope);
  const [checking, setChecking] = useState(false);
  return (
    <SettingsRow
      title={gt`Docker sandbox`}
      description={gt`Runs a separate p0code server in a container on a Docker host. Create one with the launcher script, then add it as an environment.`}
      status={
        !canCheck ? (
          gt`This connection lacks permission to check Docker on this environment.`
        ) : checking ? (
          <DockerStatus environmentId={environmentId} />
        ) : undefined
      }
      control={
        <>
          {canCheck && !checking ? (
            <Button size="xs" variant="outline" onClick={() => setChecking(true)}>
              <T>Check Docker</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            render={<a href={SANDBOX_GUIDE_URL} target="_blank" rel="noreferrer" />}
          >
            <T>Setup guide</T>
          </Button>
        </>
      }
    />
  );
}

// Mounted only after a click: the query polls the environment's Docker Engine while it is shown.
function DockerStatus({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    deployEnvironment.dockerApps({ environmentId, input: {} }),
  );
  const engine = data?.engine;
  return (
    <p role={error ? "alert" : "status"}>
      {error ??
        (engine === undefined
          ? gt`Checking Docker…`
          : engine.available
            ? engine.version
              ? gt`Docker ${{ version: engine.version }} is running on this environment.`
              : gt`Docker is running on this environment.`
            : (engine.message ?? gt`Docker is not running on this environment.`))}
    </p>
  );
}
