import { RelayOriginPicker } from "./RelayOriginPicker";
import { useAtomValue } from "@effect/atom-react";
import {
  resolveProviderInstanceBadges,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  AccountProfile,
  AccountProfileId,
  DeployAccountSummary,
  DeployOverview,
  DeployProviderSummary,
  DeployWarning,
  EnvironmentId,
  PluginInfo,
} from "@t3tools/contracts";
import { DOCKER_DEPLOY_PROVIDER_ID, isProviderAvailable } from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ContainerIcon,
  ChevronDownIcon,
  LogOutIcon,
  PlusIcon,
  RocketIcon,
  ServerIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { isWebUrl } from "../../browser/webUrl";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ensureLocalApi } from "../../localApi";
import { deployEnvironment } from "../../state/deploy";
import { useAtomCommand } from "../../state/use-atom-command";
import { ClaudeAI, OpenAI, CloudflareIcon, VercelIcon } from "../Icons";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { useEnvironmentProviders } from "../../state/environments";
import { Dialog } from "../ui/dialog";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { DeployCliSignIn } from "./DeployCliSignIn";
import { DockerAppsSettings } from "./DockerAppsSettings";
import { ProviderOptionGrid } from "./ProviderOptionGrid";
import { ProviderAccountRow } from "./ProviderSettingsControls";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function DeployProviderIcon({ id, icon }: { readonly id: string; readonly icon?: string | null }) {
  switch (id) {
    case "vercel":
      return <VercelIcon className="size-4" aria-hidden />;
    case "cloudflare":
      return <CloudflareIcon className="size-4" aria-hidden />;
    case "docker":
      return <ContainerIcon className="size-4" aria-hidden />;
    case "p0deploy":
    case "p0server":
      return <ServerIcon className="size-4" aria-hidden />;
    case "claude-artifacts":
      return <ClaudeAI className="size-4" aria-hidden />;
    case "chatgpt-sites":
      return <OpenAI className="size-4" aria-hidden />;
    default:
      return icon && /^(https:|data:image\/)/.test(icon) ? (
        <img src={icon} alt="" className="size-4 object-contain" />
      ) : (
        <RocketIcon className="size-4 text-foreground/80" aria-hidden />
      );
  }
}

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : fallback;
};

type OnLinked = (
  accountId: string,
  accountLabel?: string,
  warnings?: ReadonlyArray<DeployWarning>,
  existing?: boolean,
) => void;

export function DeployProviderSettings({
  environmentId,
  environmentLabel,
  overview,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly overview: DeployOverview;
}) {
  const gt = useGT();
  const profiles = useEnvironmentSettings(environmentId, (settings) => settings.accountProfiles);
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const [adding, setAdding] = useState(false);
  const [linkWarnings, setLinkWarnings] = useState<
    Readonly<Record<string, ReadonlyArray<DeployWarning>>>
  >({});
  const profile = profiles.find((candidate) => candidate.id === overview.activeProfileId);

  const [showAllRequested, setShowAll] = useState(false);
  const showAll = canLink && showAllRequested;
  const allQuery = useEnvironmentQuery(
    showAll
      ? deployEnvironment.overview({ environmentId, input: { includeOtherProfiles: true } })
      : null,
  );
  const otherAccounts = overview.otherProfileAccounts ?? [];
  const otherAccountCount = overview.otherProfileAccountCount ?? otherAccounts.length;
  const shownAccounts =
    showAll && allQuery.data !== null
      ? [...allQuery.data.accounts, ...(allQuery.data.otherProfileAccounts ?? [])]
      : overview.accounts;
  const groups = deployGroups(gt);
  const accounts = shownAccounts.map((account) => {
    const provider = overview.providers.find((entry) => entry.pluginId === account.pluginId);
    return { account, provider, group: deployGroup(account.pluginId, provider) };
  });

  return (
    <>
      <SettingsSection
        title={gt`Deploy accounts`}
        variant="plain"
        headerAction={
          canLink ? (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon />
              <T>Add deploy provider</T>
            </Button>
          ) : null
        }
      >
        {profile || showAll || otherAccountCount > 0 ? (
          <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs text-muted-foreground sm:px-4">
            {showAll && allQuery.data !== null ? (
              <span>{gt`All profiles`}</span>
            ) : profile ? (
              <span>{gt`Current profile: ${{ profile: profile.name }}`}</span>
            ) : null}
            {showAll && allQuery.isPending ? <span role="status">{gt`Loading…`}</span> : null}
            {showAll && allQuery.error ? <span role="alert">{allQuery.error}</span> : null}
            {!showAll && otherAccountCount > 0 ? (
              <span>{gt`Accounts in other profiles: ${{ count: otherAccountCount }}.`}</span>
            ) : null}
            {canLink && (showAll || otherAccountCount > 0) ? (
              <Button size="xs" variant="outline" onClick={() => setShowAll(!showAll)}>
                {showAll ? gt`Show current profile` : gt`Show all`}
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="space-y-4">
          {groups.map(({ key, label }) => {
            const rows = accounts.filter((entry) => entry.group === key);
            if (!rows.length) return null;
            return (
              <div key={key} className="space-y-1.5">
                <div className="flex flex-wrap items-baseline gap-x-2 px-3 text-xs sm:px-4">
                  <h3 className="font-medium">{label}</h3>
                  {key === "publishing" ? (
                    <span className="text-muted-foreground">
                      <T>A full-access agent publishes static pages only.</T>
                    </span>
                  ) : null}
                </div>
                <SettingsGroup>
                  {rows.map(({ account, provider }) => (
                    <DeployAccountRow
                      key={account.id}
                      environmentId={environmentId}
                      account={account}
                      profiles={profiles}
                      activeProfileId={overview.activeProfileId}
                      showScope={showAll}
                      provider={provider}
                      extraWarnings={linkWarnings[account.id] ?? []}
                    />
                  ))}
                </SettingsGroup>
              </div>
            );
          })}
          {accounts.length === 0 ? (
            <SettingsGroup>
              <SettingsRow
                title={gt`Not set up`}
                description={
                  otherAccountCount > 0
                    ? gt`No accounts in this profile.`
                    : gt`Connect a hosting service, server or AI publishing account.`
                }
              />
            </SettingsGroup>
          ) : null}
        </div>
      </SettingsSection>
      {adding ? (
        <AddDeployProviderDialog
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providers={overview.providers}
          accounts={shownAccounts}
          onClose={() => setAdding(false)}
          onLinked={(id, _label, warnings) => {
            setLinkWarnings((previous) => ({ ...previous, [id]: warnings ?? [] }));
          }}
        />
      ) : null}
    </>
  );
}

function deployGroups(gt: ReturnType<typeof useGT>) {
  return [
    { key: "hosting", label: gt`Hosting services` },
    { key: "servers", label: gt`Servers and containers` },
    { key: "publishing", label: gt`AI publishing` },
  ] as const;
}

function deployGroup(id: string, provider: DeployProviderSummary | undefined) {
  if (provider?.agentDriver || id === "claude-artifacts" || id === "chatgpt-sites")
    return "publishing";
  return ["p0deploy", "p0server", "docker", "dokploy"].includes(id) ? "servers" : "hosting";
}

function AddDeployProviderDialog({
  environmentId,
  environmentLabel,
  providers,
  accounts,
  onClose,
  onLinked,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providers: DeployOverview["providers"];
  readonly accounts: ReadonlyArray<DeployAccountSummary>;
  readonly onClose: () => void;
  readonly onLinked: OnLinked;
}) {
  const gt = useGT();
  const [id, setId] = useState("");
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [step, setStep] = useState(0);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [linked, setLinked] = useState<{
    readonly label: string;
    readonly existing: boolean;
  } | null>(null);
  const canEnablePlugins = useAtomValue(
    serverEnvironment.pluginsSetEnabled.permissionAtom(environmentId),
  );
  const setPluginEnabled = useAtomCommand(serverEnvironment.pluginsSetEnabled, {
    reportFailure: false,
  });
  const { refresh: refreshOverview } = useEnvironmentQueryRefresh(
    deployEnvironment.overview({ environmentId, input: {} }),
  );
  // Only plugin providers that are off need the plugin list, to say why and offer to turn them on.
  const someOff = providers.some((entry) => entry.origin === "plugin" && !entry.running);
  const pluginsQuery = useEnvironmentQuery(
    someOff && canEnablePlugins ? serverEnvironment.plugins({ environmentId, input: {} }) : null,
  );
  const plugins = pluginsQuery.data?.plugins ?? [];
  const [turningOn, setTurningOn] = useState(false);
  const [turnOnError, setTurnOnError] = useState<string | null>(null);
  const selected = providers.find((candidate) => candidate.pluginId === id);
  const provider = selected?.running ? selected : undefined;
  const offPlugin = (candidate: DeployProviderSummary | undefined) =>
    offPluginState(gt, candidate, plugins, canEnablePlugins);
  const selectedOff = offPlugin(selected);

  const turnOn = async (target: DeployProviderSummary) => {
    setTurningOn(true);
    setTurnOnError(null);
    const result = await setPluginEnabled({
      environmentId,
      input: { pluginId: target.pluginId, enabled: true },
    });
    setTurningOn(false);
    if (result._tag === "Failure") {
      setTurnOnError(failureText(result, gt`Could not turn on ${{ name: target.label }}.`));
      return;
    }
    const started = result.value.plugins.find((info) => info.manifest.id === target.pluginId);
    if (started?.state === "failed") {
      setTurnOnError(started.message ?? gt`${{ name: target.label }} did not start.`);
      return;
    }
    // The overview reports the provider as running once it reloads; Next then turns on.
    refreshOverview();
  };

  const destinations: Readonly<Record<string, string>> = {
    vercel: gt`Deploy a site or app to a Vercel project`,
    cloudflare: gt`Deploy to Cloudflare with Wrangler`,
    p0server: gt`Paste a pairing link from the p0server panel`,
    p0deploy: gt`Use SSH hosts defined in p0deploy.json`,
    docker: gt`Run containers on ${{ environment: environmentLabel }}`,
    dokploy: gt`Connect to your Dokploy dashboard`,
    "claude-artifacts": gt`Publish an artifact with Claude`,
    "chatgpt-sites": gt`Publish a site with ChatGPT`,
  };
  const sections = [...deployGroups(gt), { key: "linked", label: gt`Already linked` }];
  const option = (id: string, label: string, icon?: string | null) => {
    const candidate = providers.find((entry) => entry.pluginId === id);
    const linked = accounts.some((account) => account.pluginId === id);
    const off = offPlugin(candidate);
    const key = linked ? "linked" : deployGroup(id, candidate);
    const group = sections.findIndex((section) => section.key === key);
    return {
      id,
      label,
      icon: <DeployProviderIcon id={id} icon={icon ?? candidate?.icon ?? null} />,
      // A turned-off bundled plugin stays selectable when this person can turn it on here.
      disabled:
        (candidate?.running !== true && off?.canTurnOn !== true) ||
        (candidate?.singleAccount === true && linked),
      group,
      section: sections[group]!.label,
      hint:
        candidate?.unavailableReason ??
        off?.reason ??
        (linked
          ? candidate?.singleAccount
            ? gt`Only one connection is supported`
            : gt`Add another account`
          : (destinations[id] ?? candidate?.description)),
    };
  };
  const options = [
    option("vercel", "Vercel"),
    option("cloudflare", "Cloudflare"),
    option("p0server", gt`Your server (p0server)`),
    option("p0deploy", gt`Remote server (SSH)`),
    ...providers
      .filter(
        (provider) =>
          !["vercel", "cloudflare", "p0server", "p0deploy"].includes(provider.pluginId) &&
          !provider.retired,
      )
      .map((provider) => option(provider.pluginId, provider.label, provider.icon)),
  ].sort((a, b) => a.group - b.group);
  const finishLink: OnLinked = (accountId, label, warnings, existing) => {
    setLinked({ label: label ?? provider?.label ?? id, existing: existing === true });
    onLinked(accountId, label, warnings, existing);
  };

  return (
    <Dialog
      open
      disablePointerDismissal={busy}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <WizardPopup size="wide" initialFocus={cancelButton}>
        <WizardHeader
          title={gt`Add deploy provider`}
          description={gt`Choose where to deploy from ${{ environment: environmentLabel }}.`}
        >
          <WizardSteps
            steps={[gt({ context: "wizard step" })`Provider`, gt`Connect`, gt`Done`]}
            currentStep={step === 0 ? 0 : linked ? 2 : 1}
            summaries={[provider?.label ?? null]}
          />
        </WizardHeader>
        <WizardPanel>
          {step === 0 ? (
            <>
              <ProviderOptionGrid
                options={options}
                value={id}
                onValueChange={(next) => {
                  setId(next);
                  setTurnOnError(null);
                }}
                disabled={turningOn}
                aria-label={gt`Deploy providers`}
              />
              {selected && selectedOff?.canTurnOn ? (
                <SettingsGroup className="mt-3">
                  <SettingsRow
                    title={selected.label}
                    description={
                      selected.pluginId === DOCKER_DEPLOY_PROVIDER_ID
                        ? gt`Docker is included with p0code but turned off. Turning it on lets p0code build and run apps with Docker Engine on this machine.`
                        : gt`${{ name: selected.label }} is included with p0code but turned off. Turn it on to link an account.`
                    }
                  >
                    <div className="space-y-2 py-3">
                      <Button size="sm" disabled={turningOn} onClick={() => void turnOn(selected)}>
                        {turningOn ? gt`Turning on…` : gt`Turn on ${{ name: selected.label }}`}
                      </Button>
                      {turnOnError ? (
                        <p role="alert" className="text-sm text-destructive">
                          {turnOnError}
                        </p>
                      ) : null}
                    </div>
                  </SettingsRow>
                </SettingsGroup>
              ) : null}
              <p className="mt-3 text-xs text-muted-foreground">
                <T>
                  Find more providers in{" "}
                  <Link to="/settings/plugins" className="underline" onClick={onClose}>
                    Plugins
                  </Link>
                  .
                </T>
              </p>
            </>
          ) : linked ? (
            <SettingsGroup>
              <ProviderAccountRow description={gt`Signed in as ${{ account: linked.label }}`} />
              {linked.existing ? (
                <p className="px-4 py-2 text-sm text-muted-foreground">
                  <T>Already linked; updated its sign-in.</T>
                </p>
              ) : null}
            </SettingsGroup>
          ) : provider ? (
            <div className="space-y-3">
              <SettingsGroup>
                {provider.pluginId === DOCKER_DEPLOY_PROVIDER_ID ? (
                  <DeployDockerLink
                    environmentId={environmentId}
                    provider={provider}
                    onLinked={finishLink}
                    onBusyChange={setBusy}
                  />
                ) : provider.agentDriver ? (
                  <DeployAgentSignIn
                    environmentId={environmentId}
                    provider={provider}
                    onLinked={finishLink}
                    onBusyChange={setBusy}
                  />
                ) : provider.cliAuth && !advanced ? (
                  <DeployCliSignIn
                    environmentId={environmentId}
                    provider={provider}
                    onLinked={finishLink}
                    onActiveChange={setBusy}
                  />
                ) : (
                  <DeployCredentialSignIn
                    provider={provider}
                    environmentId={environmentId}
                    advanced={advanced}
                    onLinked={finishLink}
                    onBusyChange={setBusy}
                  />
                )}
              </SettingsGroup>
              {!provider.agentDriver &&
              !provider.link &&
              !["p0server", "p0deploy", DOCKER_DEPLOY_PROVIDER_ID].includes(provider.pluginId) ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  className="ms-1 sm:ms-2"
                  disabled={busy}
                  aria-expanded={advanced}
                  onClick={() => setAdvanced(!advanced)}
                >
                  {advanced ? gt`Hide advanced options` : gt`Advanced`}
                </Button>
              ) : null}
            </div>
          ) : null}
        </WizardPanel>
        <WizardFooter>
          {linked ? (
            <Button
              size="sm"
              onClick={() => {
                refreshOverview();
                onClose();
              }}
            >
              <T>Done</T>
            </Button>
          ) : (
            <>
              <Button
                ref={cancelButton}
                size="sm"
                variant={step === 0 ? "ghost-muted" : "outline"}
                disabled={busy}
                onClick={() => {
                  if (step === 0) onClose();
                  else {
                    setStep(0);
                    setAdvanced(false);
                  }
                }}
              >
                {step === 0 ? gt`Cancel` : gt`Back`}
              </Button>
              {step === 0 ? (
                <Button
                  size="sm"
                  disabled={
                    !provider || turningOn || options.find((option) => option.id === id)?.disabled
                  }
                  onClick={() => setStep(1)}
                >
                  {provider ? gt`Next with ${{ name: provider.label }}` : gt`Next`}
                </Button>
              ) : null}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** Why a plugin provider is off, and whether this person can turn it on from the wizard. */
function offPluginState(
  gt: ReturnType<typeof useGT>,
  provider: DeployProviderSummary | undefined,
  plugins: ReadonlyArray<PluginInfo>,
  canEnable: boolean,
): { readonly reason: string; readonly canTurnOn: boolean } | null {
  if (provider === undefined || provider.origin !== "plugin" || provider.running) return null;
  const plugin = plugins.find((info) => info.manifest.id === provider.pluginId);
  if (plugin?.state === "starting") return { reason: gt`Starting…`, canTurnOn: false };
  const bundled = plugin?.origin === "bundled";
  if (plugin?.state === "failed") {
    return {
      reason: plugin.message ?? gt`Failed to start. Check Plugins.`,
      canTurnOn: bundled && canEnable,
    };
  }
  if (!canEnable)
    return {
      reason: gt`Turned off. Ask someone who can manage plugins to turn it on.`,
      canTurnOn: false,
    };
  if (plugin === undefined) return { reason: gt`Not running. Check Plugins.`, canTurnOn: false };
  if (!bundled) return { reason: gt`Turned off in Plugins.`, canTurnOn: false };
  return { reason: gt`Turned off. Select it to turn it on.`, canTurnOn: true };
}

/** Docker needs no sign-in: linking checks that Docker Engine answers and turns Docker deploys on. */
function DeployDockerLink({
  environmentId,
  provider,
  onLinked,
  onBusyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: DeployProviderSummary;
  readonly onLinked: OnLinked;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const gt = useGT();
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(deployEnvironment.link, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <ProviderAccountRow
      description={gt`Uses Docker Engine on this machine. No sign-in needed: p0code checks that Docker answers.`}
    >
      <div className="space-y-2 py-3">
        <Button
          size="sm"
          disabled={!canLink || busy}
          onClick={async () => {
            setBusy(true);
            onBusyChange(true);
            setFailure(null);
            const result = await link({ environmentId, input: { pluginId: provider.pluginId } });
            setBusy(false);
            onBusyChange(false);
            if (result._tag === "Failure") {
              setFailure(failureText(result, gt`Docker is not available.`));
            } else if (result.value.result._tag === "linked") {
              onLinked(
                result.value.accountId,
                result.value.result.accountLabel,
                result.value.result.warnings,
                result.value.existing,
              );
            } else {
              setFailure(gt`Docker did not link. Try again.`);
            }
          }}
        >
          {busy ? gt`Linking…` : gt`Link Docker`}
        </Button>
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
      </div>
    </ProviderAccountRow>
  );
}

function DeployAgentSignIn({
  environmentId,
  provider,
  accountId,
  currentInstanceId,
  onLinked,
  onBusyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: DeployProviderSummary;
  readonly accountId?: DeployAccountSummary["id"];
  /** The instance this account is pinned to when reconnecting; preselected, never silently swapped. */
  readonly currentInstanceId?: string | null;
  readonly onLinked: OnLinked;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const gt = useGT();
  const instances = (useEnvironmentProviders().get(environmentId) ?? []).filter(
    (instance) => instance.driver === provider.agentDriver,
  );
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(deployEnvironment.link, { reportFailure: false });
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const usable = instances.filter(
    (instance) =>
      instance.enabled &&
      instance.installed &&
      isProviderAvailable(instance) &&
      instance.auth.status === "authenticated" &&
      instance.models.length > 0 &&
      exhaustedUsageWindow(instance, now) === undefined,
  );
  const instanceId =
    selected ??
    (currentInstanceId !== undefined
      ? currentInstanceId !== null &&
        instances.some((instance) => instance.instanceId === currentInstanceId)
        ? currentInstanceId
        : ""
      : (usable[0]?.instanceId ?? instances[0]?.instanceId ?? ""));
  const badges = resolveProviderInstanceBadges(instances);
  const resolvedNames = instances.map((instance) => resolveProviderInstanceDisplayName(instance));
  const nameCounts = new Map<string, number>();
  for (const name of resolvedNames) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const labelOf = (instance: (typeof instances)[number], index: number): string => {
    const name = resolvedNames[index]!;
    if ((nameCounts.get(name) ?? 0) <= 1) return name;
    const badge = badges.get(instance.instanceId);
    return badge === undefined ? name : `${name} (${badge})`;
  };
  const unavailableHint = (instance: (typeof instances)[number]): string => {
    if (!instance.enabled) return gt`Turn on in Settings → Providers.`;
    if (!instance.installed) return gt`Install in Settings → Providers.`;
    if (!isProviderAvailable(instance)) return instance.unavailableReason ?? gt`Not available yet`;
    if (instance.auth.status !== "authenticated") return gt`Sign in in Settings → Providers.`;
    if (instance.models.length === 0) return gt`No model available.`;
    if (exhaustedUsageWindow(instance, now) !== undefined) return gt`Usage limit reached.`;
    return gt`Not available yet`;
  };
  return (
    <ProviderAccountRow
      description={gt`Choose the account for a full-access agent to publish static pages. Server code and databases aren’t supported.`}
    >
      <div className="space-y-3 py-3">
        <ProviderOptionGrid
          aria-label={gt`Publishing account`}
          value={instanceId}
          onValueChange={setSelected}
          disabled={!canLink || busy}
          options={instances.map((instance, index) => ({
            id: instance.instanceId,
            label: labelOf(instance, index),
            icon: <DeployProviderIcon id={provider.pluginId} />,
            disabled: !usable.includes(instance),
            ...(!usable.includes(instance) ? { hint: unavailableHint(instance) } : {}),
          }))}
        />
        {instances.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>Add an account in Settings → Providers first.</T>
          </p>
        ) : null}
        <Button
          size="sm"
          disabled={
            !canLink || busy || !usable.some((instance) => instance.instanceId === instanceId)
          }
          onClick={async () => {
            setBusy(true);
            onBusyChange(true);
            setFailure(null);
            const result = await link({
              environmentId,
              input: {
                pluginId: provider.pluginId,
                ...(accountId === undefined ? {} : { accountId }),
                teamId: instanceId,
              },
            });
            setBusy(false);
            onBusyChange(false);
            if (result._tag === "Failure") setFailure(failureText(result, gt`The request failed.`));
            else if (result.value.result._tag === "linked")
              onLinked(
                result.value.accountId,
                result.value.result.accountLabel,
                result.value.result.warnings,
                result.value.existing,
              );
          }}
        >
          {busy ? gt`Linking…` : gt`Link`}
        </Button>
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
      </div>
    </ProviderAccountRow>
  );
}

function DeployCredentialSignIn({
  environmentId,
  provider,
  account,
  advanced,
  onLinked,
  onBusyChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: DeployProviderSummary;
  readonly account?: DeployAccountSummary;
  readonly advanced: boolean;
  readonly onLinked: OnLinked;
  readonly onBusyChange?: (busy: boolean) => void;
}) {
  const gt = useGT();
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const link = useAtomCommand(deployEnvironment.link, { reportFailure: false });
  const [teamId, setTeamId] = useState(account?.teamId ?? "");
  const [relayOrigin, setRelayOrigin] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);

  // Both one-time portal links and legacy CLI lines contain credentials.
  const connectionLine = provider.pluginId === "p0server";
  const serverAddress = connectionLine ? URL.parse(token.trim().split(/\s+/)[0] ?? "") : null;
  const withToken = advanced || connectionLine || provider.link !== undefined;

  const submit = async () => {
    if (
      connectionLine &&
      relayOrigin &&
      !(
        token.trim().startsWith(relayOrigin + "/#token=") ||
        token.trim().startsWith(relayOrigin + "/#pair=")
      )
    ) {
      setFailure(gt`Paste the pairing link for the selected server, or choose Bring your own.`);
      return;
    }
    setBusy(true);
    onBusyChange?.(true);
    setFailure(null);
    const result = await link({
      environmentId,
      input: {
        pluginId: provider.pluginId,
        ...(account ? { accountId: account.id } : {}),
        ...((advanced || provider.link) && teamId.trim() ? { teamId: teamId.trim() } : {}),
        ...(withToken && token.trim() ? { token: token.trim() } : {}),
      },
    });
    // A refused connection line stays, so a typo can be fixed instead of pasted again.
    if (!(connectionLine && result._tag === "Failure")) setToken("");
    setBusy(false);
    onBusyChange?.(false);
    if (result._tag === "Failure") {
      setFailure(failureText(result, gt`The request failed.`));
    } else if (result.value.result._tag === "pending") {
      setAuthorizeUrl(
        isWebUrl(result.value.result.authorizeUrl) ? result.value.result.authorizeUrl : null,
      );
    } else {
      onLinked(
        result.value.accountId,
        result.value.result.accountLabel,
        result.value.result.warnings,
        result.value.existing,
      );
    }
  };

  return (
    <ProviderAccountRow
      description={
        provider.link?.hint ??
        provider.linkHint ??
        (advanced ? gt`Sign in with an access token.` : gt`Sign in on the deploy host.`)
      }
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={
            !canLink ||
            busy ||
            (advanced && provider.cliAuth && !token.trim()) ||
            (connectionLine && !token.trim()) ||
            (provider.link !== undefined && (!token.trim() || !teamId.trim()))
          }
          onClick={() => void submit()}
        >
          {connectionLine
            ? busy
              ? gt`Linking…`
              : gt`Link`
            : advanced && token.trim()
              ? gt`Link with access token`
              : provider.linkHint || provider.link
                ? gt`Link`
                : gt`Sign in`}
        </Button>
      }
    >
      {connectionLine ? (
        <div className="py-2">
          <RelayOriginPicker
            environmentId={environmentId}
            kind="deployOrigins"
            value={relayOrigin}
            disabled={!canLink || busy}
            onChange={(origin) => {
              setRelayOrigin(origin);
              setToken("");
              setFailure(null);
            }}
          />
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            size="sm"
            value={token}
            disabled={!canLink || busy}
            placeholder={(relayOrigin || "https://p0s.example.com") + "/#pair=…"}
            aria-label={gt`Pairing link or p0s connect line`}
            onChange={(event) => {
              setToken(event.target.value);
              setFailure(null);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                canLink &&
                !busy &&
                token.trim()
              ) {
                void submit();
              }
            }}
          />
          {serverAddress?.protocol === "https:" && /^#(?:token|pair)=/.test(serverAddress.hash) && (
            <p className="mt-1 text-xs text-muted-foreground">{gt`Server: ${{ host: serverAddress.host }}`}</p>
          )}
        </div>
      ) : advanced || provider.link ? (
        <div className="grid gap-2 py-2 sm:grid-cols-2">
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            size="sm"
            value={token}
            disabled={!canLink || busy}
            placeholder={provider.link?.tokenLabel ?? gt`Access token`}
            aria-label={
              provider.link?.tokenLabel ?? gt`${{ provider: provider.label }} access token`
            }
            onChange={(event) => setToken(event.target.value)}
          />
          {account === undefined || provider.link ? (
            <Input
              size="sm"
              value={teamId}
              disabled={!canLink || busy}
              placeholder={provider.link?.accountIdPlaceholder ?? gt`Team ID (optional)`}
              aria-label={
                provider.link?.accountIdLabel ?? gt`${{ provider: provider.label }} team ID`
              }
              onChange={(event) => setTeamId(event.target.value)}
            />
          ) : null}
        </div>
      ) : null}
      {authorizeUrl ? (
        <Button
          size="sm"
          variant="outline"
          render={<a href={authorizeUrl} target="_blank" rel="noreferrer" />}
        >
          <T>Finish signing in</T>
        </Button>
      ) : null}
      {failure ? (
        <p role="alert" className="py-1 text-sm text-destructive">
          {failure}
        </p>
      ) : null}
    </ProviderAccountRow>
  );
}

function DeployAccountRow({
  environmentId,
  account,
  profiles,
  activeProfileId,
  showScope,
  provider,
  extraWarnings,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: DeployAccountSummary;
  readonly profiles: ReadonlyArray<AccountProfile>;
  readonly activeProfileId: AccountProfileId | null;
  readonly showScope: boolean;
  readonly provider: DeployProviderSummary | undefined;
  readonly extraWarnings: ReadonlyArray<DeployWarning>;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(deployEnvironment.updateAccount.permissionAtom(environmentId));
  const canUnlink = useAtomValue(deployEnvironment.unlink.permissionAtom(environmentId));
  const updateAccount = useAtomCommand(deployEnvironment.updateAccount, { reportFailure: false });
  const unlink = useAtomCommand(deployEnvironment.unlink);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<"manage" | "reconnect" | null>(null);
  const canLink = useAtomValue(deployEnvironment.link.permissionAtom(environmentId));
  const [error, setError] = useState<string | null>(null);
  const name = account.label ?? account.status.accountLabel ?? provider?.label ?? account.pluginId;
  const assignedProfiles = profiles.filter(({ id }) => account.profileIds.includes(id));
  const providerName = provider?.label ?? account.pluginId;
  const enabled = account.enabled !== false;
  const linked = account.status.state === "linked";
  const running = provider?.running === true;
  const identity = account.status.accountLabel;
  const scope =
    account.profileIds.length === 0
      ? gt`All profiles`
      : assignedProfiles.map((profile) => profile.name).join(", ") || gt`No matching profile`;
  const problem = !running
    ? (provider?.unavailableReason ?? gt`Provider unavailable`)
    : linked
      ? null
      : account.status.state === "expired"
        ? gt`Sign-in expired`
        : (account.status.message ?? gt`Not linked`);
  const warnings = [
    ...new Map(
      [...(account.status.warnings ?? []), ...extraWarnings].map((warning) => [
        `${warning.code}:${warning.message}`,
        warning,
      ]),
    ).values(),
  ];

  const update = async (patch: Omit<Parameters<typeof updateAccount>[0]["input"], "accountId">) => {
    setBusy(true);
    setError(null);
    const result = await updateAccount({
      environmentId,
      input: { accountId: account.id, ...patch },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(failureText(result, gt`The request failed.`));
      return false;
    }
    return true;
  };

  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      if (
        await ensureLocalApi().dialogs.confirm(
          gt`Sign out of ${{ account: name }}? This removes its deploy target mappings and deployment history from this environment.`,
        )
      ) {
        await unlink({ environmentId, input: { accountId: account.id } });
      }
    } catch {
      setError(gt`Could not sign out. Try again.`);
    }
    setBusy(false);
  };

  return (
    <div data-testid={`deploy-account-${account.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
          <span className="shrink-0">
            <DeployProviderIcon id={account.pluginId} icon={provider?.icon ?? null} />
          </span>
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
              <span className="font-medium">{providerName}</span>
              {name !== providerName ? <span className="text-muted-foreground">{name}</span> : null}
            </div>
            {linked && identity && identity !== name && identity !== providerName ? (
              <p className="text-xs text-muted-foreground">{gt`Signed in as ${{ account: identity }}`}</p>
            ) : null}
            {showScope ? <p className="text-xs text-muted-foreground">{scope}</p> : null}
            {problem ? <p className="text-xs text-warning-foreground">{problem}</p> : null}
          </div>
        </div>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          {!running ? (
            <Button
              size="xs"
              variant="outline"
              render={<Link to="/settings/plugins" search={{ machine: environmentId }} />}
            >
              <T>Open Plugins</T>
            </Button>
          ) : !linked && canLink ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              aria-expanded={panel === "reconnect"}
              onClick={() => setPanel(panel === "reconnect" ? null : "reconnect")}
            >
              <T>Reconnect</T>
            </Button>
          ) : null}
          {canUpdate || canUnlink ? (
            <Button
              variant="ghost-muted"
              size="xs"
              disabled={busy}
              aria-label={gt`Manage ${{ provider: name }}`}
              aria-expanded={panel === "manage"}
              onClick={() => setPanel(panel === "manage" ? null : "manage")}
            >
              <T>Manage</T>
              <ChevronDownIcon className={panel === "manage" ? "rotate-180" : undefined} />
            </Button>
          ) : null}
          <Switch
            checked={enabled}
            disabled={!canUpdate || busy}
            onCheckedChange={(next) => void update({ enabled: next })}
            aria-label={gt`Enable ${{ provider: name }}`}
          />
        </div>
      </div>
      {error ? (
        <p role="alert" className="px-4 pb-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="space-y-1 px-3 pb-2 sm:px-4" data-testid="deploy-account-warnings">
          {warnings.map((warning) => (
            <li
              key={`${warning.code}:${warning.message}`}
              className="flex items-start gap-1.5 text-xs text-warning-foreground"
            >
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
              {account.pluginId === "vercel" && warning.code === "team-scope"
                ? gt`The access token must allow deployments to this Vercel team.`
                : warning.message}
            </li>
          ))}
        </ul>
      ) : null}
      {running && !linked && provider && canLink && panel === "reconnect" ? (
        account.auth === "cli" ? (
          <DeployCliSignIn
            accountId={account.id}
            environmentId={environmentId}
            provider={provider}
            onLinked={() => setPanel(null)}
            onActiveChange={setBusy}
          />
        ) : provider.agentDriver ? (
          <DeployAgentSignIn
            accountId={account.id}
            currentInstanceId={account.teamId ?? null}
            environmentId={environmentId}
            provider={provider}
            onLinked={() => setPanel(null)}
            onBusyChange={setBusy}
          />
        ) : (
          <DeployCredentialSignIn
            account={account}
            environmentId={environmentId}
            provider={provider}
            advanced={
              provider.pluginId !== "p0deploy" && provider.pluginId !== DOCKER_DEPLOY_PROVIDER_ID
            }
            onLinked={() => setPanel(null)}
            onBusyChange={setBusy}
          />
        )
      ) : null}
      {panel === "manage" ? (
        <div className="border-t border-border/50 bg-muted/15">
          <SettingsRow
            title={gt`Display name`}
            control={
              <DraftInput
                size="sm"
                className="w-full max-w-64"
                value={account.label ?? ""}
                disabled={!canUpdate || busy}
                placeholder={account.status.accountLabel ?? providerName}
                aria-label={gt`Display name for ${{ account: name }}`}
                spellCheck={false}
                onCommit={(value) => {
                  const label = value.trim() || null;
                  if (label !== account.label) void update({ label });
                }}
              />
            }
          />
          {profiles.length > 0 ? (
            <DeployProfileAccess
              key={JSON.stringify([
                environmentId,
                account.id,
                account.profileIds,
                profiles.map(({ id }) => id),
                activeProfileId,
                canUpdate,
              ])}
              profiles={profiles}
              activeProfileId={activeProfileId}
              initialIds={
                account.profileIds.length === 0 ? null : assignedProfiles.map(({ id }) => id)
              }
              disabled={!canUpdate || busy}
              onSave={(profileIds) => update({ profileIds })}
              onCancel={() => setError(null)}
            />
          ) : null}
          {canUnlink ? (
            <div className="flex justify-end px-3 pb-3 sm:px-4">
              <Button
                size="sm"
                variant="ghost-destructive"
                disabled={busy}
                onClick={() => void signOut()}
              >
                <LogOutIcon />
                <T>Sign out</T>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {account.pluginId === DOCKER_DEPLOY_PROVIDER_ID && enabled ? (
        <div className="px-3 pb-3 sm:px-4">
          <DockerAppsSettings environmentId={environmentId} />
        </div>
      ) : null}
    </div>
  );
}

// The wire format uses [] for unrestricted access. Keep an empty selection distinct
// until the user explicitly chooses to include future profiles.
function DeployProfileAccess({
  profiles,
  activeProfileId,
  initialIds,
  disabled,
  onSave,
  onCancel,
}: {
  readonly profiles: ReadonlyArray<AccountProfile>;
  readonly activeProfileId: AccountProfileId | null;
  readonly initialIds: ReadonlyArray<AccountProfileId> | null;
  readonly disabled: boolean;
  readonly onSave: (ids: ReadonlyArray<AccountProfileId>) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [saved, setSaved] = useState(initialIds);
  const [draft, setDraft] = useState(initialIds);
  const selected = draft ?? profiles.map(({ id }) => id);
  const dirty =
    saved === null || draft === null
      ? saved !== draft
      : saved.length !== draft.length || draft.some((id) => !saved.includes(id));
  const empty = selected.length === 0;
  return (
    <SettingsRow
      title={gt`Profile access`}
      description={gt`Choose which profiles can deploy with this account.`}
    >
      <fieldset
        aria-label={gt`Profile access`}
        className="mt-2 mb-3 min-w-0 divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60"
      >
        {profiles.map((profile) => (
          <label
            key={profile.id}
            className="flex min-h-9 items-center gap-2.5 px-3 py-2 text-sm has-enabled:cursor-pointer hover:bg-muted/40"
          >
            <Checkbox
              checked={selected.includes(profile.id)}
              aria-label={profile.name}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setDraft(
                  checked ? [...selected, profile.id] : selected.filter((id) => id !== profile.id),
                )
              }
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">{profile.name}</span>
            {profile.id === activeProfileId ? (
              <span className="ms-auto text-xs text-muted-foreground">{gt`Current`}</span>
            ) : null}
          </label>
        ))}
        {selected.length === profiles.length ? (
          <label className="flex min-h-9 items-center gap-2.5 bg-muted/25 px-3 py-2 text-sm has-enabled:cursor-pointer hover:bg-muted/40">
            <Checkbox
              checked={draft === null}
              disabled={disabled}
              onCheckedChange={(checked) => setDraft(checked ? null : profiles.map(({ id }) => id))}
            />
            <T>Also allow future profiles</T>
          </label>
        ) : null}
      </fieldset>
      {empty ? (
        <p
          role="alert"
          className="mb-2 text-xs text-destructive"
        >{gt`Select at least one profile.`}</p>
      ) : null}
      {dirty ? (
        <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
          {activeProfileId !== null &&
          !empty &&
          (saved === null || saved.includes(activeProfileId)) &&
          !selected.includes(activeProfileId) ? (
            <p className="me-auto text-xs text-muted-foreground">{gt`After saving, choose Show all to find this account.`}</p>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setDraft(saved);
              onCancel();
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={disabled || empty}
            onClick={async () => {
              if (!empty && (await onSave(draft ?? []))) setSaved(draft);
            }}
          >
            <T>Save changes</T>
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
