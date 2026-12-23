import { RelayOriginPicker } from "./RelayOriginPicker";
import { useAtomValue } from "@effect/atom-react";
import { deployAccountDisplayName } from "@t3tools/client-runtime/state/deploy";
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
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ContainerIcon,
  EllipsisIcon,
  LogOutIcon,
  PlusIcon,
  RocketIcon,
  ServerIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { ProviderInstancesLayout, type ProviderInstanceListRow } from "./ProviderInstancesLayout";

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
import { Radio, RadioGroup } from "../ui/radio-group";
import { useEnvironmentProviders } from "../../state/environments";
import { Dialog } from "../ui/dialog";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { DeployCliSignIn } from "./DeployCliSignIn";
import { DockerAppsSettings } from "./DockerAppsSettings";
import { ProviderOptionGrid } from "./ProviderOptionGrid";
import {
  AddProviderButton,
  ProviderAccountRow,
  ProviderInstanceSettingsCard,
} from "./ProviderSettingsControls";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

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
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = shownAccounts.find((account) => account.id === selectedId) ?? shownAccounts[0];
  const rows: ProviderInstanceListRow[] = shownAccounts.map((account) => {
    const provider = overview.providers.find(
      (candidate) => candidate.pluginId === account.pluginId,
    );
    const enabled = account.enabled !== false;
    return {
      id: account.id,
      icon: <DeployProviderIcon id={account.pluginId} icon={provider?.icon ?? null} />,
      name: deployAccountDisplayName(account),
      status: deployAccountStatusText(gt, account, provider),
      statusTone: !enabled
        ? "disabled"
        : account.status.state === "linked"
          ? "ready"
          : account.status.state === "error"
            ? "error"
            : "warning",
      dimmed: !enabled,
      trailing: (
        <DeployAccountToggle environmentId={environmentId} account={account} enabled={enabled} />
      ),
      testId: `deploy-account-${account.id}`,
    };
  });

  return (
    <>
      <ProviderInstancesLayout
        title={gt`Deploy providers`}
        titleAction={
          canLink ? (
            <AddProviderButton label={gt`Add deploy provider`} onClick={() => setAdding(true)} />
          ) : null
        }
        listFooter={
          canLink ? (
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4"
              onClick={() => setAdding(true)}
            >
              <PlusIcon className="size-4 shrink-0" />
              <T>Add deploy provider</T>
            </button>
          ) : null
        }
        toolbar={
          <div className="flex flex-wrap items-center gap-2 px-3 text-xs text-muted-foreground sm:px-4">
            <span>
              {(showAll && allQuery.data !== null) || !profile
                ? gt`Showing all accounts.`
                : gt`Current profile: ${{ profile: profile.name }}. Includes accounts used in all profiles.`}
            </span>
            {showAll && allQuery.isPending ? <span role="status">{gt`Loading…`}</span> : null}
            {showAll && allQuery.error ? <span role="alert">{allQuery.error}</span> : null}
            {showAll || otherAccountCount > 0 ? (
              <>
                {!showAll ? (
                  <span>{gt`Accounts in other profiles: ${{ count: otherAccountCount }}.`}</span>
                ) : null}
                {canLink ? (
                  <Button size="xs" variant="outline" onClick={() => setShowAll(!showAll)}>
                    {showAll ? gt`Show current profile` : gt`Show all`}
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        }
        groups={[{ id: "accounts", rows }]}
        selectedId={selected?.id ?? null}
        onSelect={setSelectedId}
        listLabel={gt`Deploy accounts`}
        detailLabel={gt`Deploy account settings`}
        detail={
          selected ? (
            <>
              <DeployAccountCard
                key={selected.id}
                environmentId={environmentId}
                account={selected}
                profiles={profiles}
                activeProfileId={overview.activeProfileId}
                provider={overview.providers.find(
                  (provider) => provider.pluginId === selected.pluginId,
                )}
                extraWarnings={linkWarnings[selected.id] ?? []}
              />
              {selected.pluginId === "docker" && selected.enabled !== false ? (
                <DockerAppsSettings environmentId={environmentId} />
              ) : null}
            </>
          ) : (
            <SettingsRow
              title={gt`Not set up`}
              description={
                otherAccountCount > 0
                  ? gt`No accounts in this profile.`
                  : gt`No accounts linked yet.`
              }
            />
          )
        }
      />
      {adding ? (
        <AddDeployProviderDialog
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providers={overview.providers}
          accounts={shownAccounts}
          onClose={() => setAdding(false)}
          onLinked={(id, _label, warnings) => {
            if (warnings?.length) {
              setLinkWarnings((previous) => ({ ...previous, [id]: warnings }));
            }
            setSelectedId(id);
          }}
        />
      ) : null}
    </>
  );
}

function deployAccountStatusText(
  gt: ReturnType<typeof useGT>,
  account: DeployAccountSummary,
  provider: DeployProviderSummary | undefined,
): string {
  if (account.enabled === false) return gt({ context: "provider status" })`Disabled`;
  if (provider?.running !== true) return gt`Not available yet`;
  switch (account.status.state) {
    case "linked":
      return account.status.accountLabel
        ? gt`Linked · ${{ account: account.status.accountLabel }}`
        : gt`Linked`;
    case "expired":
      return gt`Sign-in expired`;
    case "error":
      return gt({ context: "deploy provider status" })`Error`;
    default:
      return gt`Not linked`;
  }
}

function DeployAccountToggle({
  environmentId,
  account,
  enabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: DeployAccountSummary;
  readonly enabled: boolean;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(deployEnvironment.updateAccount.permissionAtom(environmentId));
  const updateAccount = useAtomCommand(deployEnvironment.updateAccount);
  const [busy, setBusy] = useState(false);
  return (
    <Switch
      checked={enabled}
      disabled={!canUpdate || busy}
      onCheckedChange={async (next) => {
        setBusy(true);
        await updateAccount({ environmentId, input: { accountId: account.id, enabled: next } });
        setBusy(false);
      }}
      aria-label={gt`Enable ${{ provider: deployAccountDisplayName(account) }}`}
    />
  );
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
  const sections = [gt`Hosting services`, gt`Servers and containers`, gt`Already linked`] as const;
  const option = (id: string, label: string, icon?: string | null) => {
    const candidate = providers.find((entry) => entry.pluginId === id);
    const linked = accounts.some((account) => account.pluginId === id);
    const off = offPlugin(candidate);
    const group = linked ? 2 : ["p0deploy", "p0server", "docker", "dokploy"].includes(id) ? 1 : 0;
    return {
      id,
      label,
      icon: <DeployProviderIcon id={id} icon={icon ?? candidate?.icon ?? null} />,
      // A turned-off bundled plugin stays selectable when this person can turn it on here.
      disabled:
        (candidate?.running !== true && off?.canTurnOn !== true) ||
        (candidate?.singleAccount === true && linked),
      group,
      section: sections[group],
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
              {!provider.agentDriver && provider.pluginId !== DOCKER_DEPLOY_PROVIDER_ID ? (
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
      description={gt`Choose the account that publishes. Supports plain web pages, such as a built React or Vite site, without server code or a database.`}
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

function DeployAccountCard({
  environmentId,
  account,
  profiles,
  activeProfileId,
  provider,
  extraWarnings,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: DeployAccountSummary;
  readonly profiles: ReadonlyArray<AccountProfile>;
  readonly activeProfileId: AccountProfileId | null;
  readonly provider: DeployProviderSummary | undefined;
  readonly extraWarnings: ReadonlyArray<DeployWarning>;
}) {
  const gt = useGT();
  const canUpdate = useAtomValue(deployEnvironment.updateAccount.permissionAtom(environmentId));
  const canUnlink = useAtomValue(deployEnvironment.unlink.permissionAtom(environmentId));
  const updateAccount = useAtomCommand(deployEnvironment.updateAccount);
  const unlink = useAtomCommand(deployEnvironment.unlink);
  const [busy, setBusy] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = deployAccountDisplayName(account);
  const validProfileIds = account.profileIds.filter((id) =>
    profiles.some((profile) => profile.id === id),
  );
  const defaultProfile = profiles.find((profile) => profile.id === activeProfileId) ?? profiles[0];
  const providerName = provider?.label ?? account.pluginId;
  const enabled = account.enabled !== false;
  const linked = account.status.state === "linked";
  const running = provider?.running === true;
  const status = !enabled
    ? gt({ context: "provider status" })`Disabled`
    : !running
      ? gt`Not available yet`
      : linked
        ? gt`Linked`
        : account.status.state === "expired"
          ? gt`Sign-in expired`
          : account.status.state === "error"
            ? gt({ context: "deploy provider status" })`Error`
            : gt`Not linked`;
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
    await updateAccount({ environmentId, input: { accountId: account.id, ...patch } });
    setBusy(false);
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
    <ProviderInstanceSettingsCard
      title={name}
      icon={<DeployProviderIcon id={account.pluginId} icon={provider?.icon ?? null} />}
      status={
        error ? (
          <span role="alert">{error}</span>
        ) : running && enabled && account.auth === "cli" && account.status.state === "error" ? (
          (account.status.message ?? status)
        ) : (
          status
        )
      }
      headerAction={
        <div className="flex items-center gap-2">
          {canUnlink ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    disabled={busy}
                    aria-label={gt`Manage ${{ provider: name }}`}
                  >
                    <EllipsisIcon />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem variant="destructive" onClick={() => void signOut()}>
                  <LogOutIcon />
                  <T>Sign out</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      }
    >
      {running && !linked && provider && account.auth === "cli" ? (
        <DeployCliSignIn accountId={account.id} environmentId={environmentId} provider={provider} />
      ) : (
        <ProviderAccountRow
          description={
            linked
              ? gt`Signed in as ${{ account: account.status.accountLabel ?? name }}`
              : (account.status.message ?? gt`Not linked`)
          }
          control={
            !running ? (
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Open Plugins</T>
              </Button>
            ) : !linked && provider?.agentDriver ? (
              <Button
                size="sm"
                variant="outline"
                aria-expanded={relinking}
                onClick={() => setRelinking(!relinking)}
              >
                <T>Reconnect</T>
              </Button>
            ) : !linked ? (
              <Button
                size="sm"
                variant="outline"
                aria-expanded={relinking}
                onClick={() => setRelinking(!relinking)}
              >
                <T>Advanced</T>
              </Button>
            ) : undefined
          }
        >
          {account.teamId && !provider?.link && !provider?.agentDriver ? (
            <p className="py-1 font-mono text-xs text-muted-foreground">
              {gt`Team: ${{ team: account.teamId }}`}
            </p>
          ) : null}
          {warnings.length > 0 ? (
            <ul className="space-y-1 py-1" data-testid="deploy-account-warnings">
              {warnings.map((warning) => (
                <li
                  key={`${warning.code}:${warning.message}`}
                  className="flex items-start gap-1.5 text-xs text-warning-foreground"
                >
                  <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
                  {warning.message}
                </li>
              ))}
            </ul>
          ) : null}
        </ProviderAccountRow>
      )}
      {running &&
      !linked &&
      provider &&
      !provider.agentDriver &&
      account.auth !== "cli" &&
      relinking ? (
        <DeployCredentialSignIn
          account={account}
          environmentId={environmentId}
          provider={provider}
          advanced
          onLinked={() => setRelinking(false)}
        />
      ) : null}
      {running && !linked && provider?.agentDriver && relinking ? (
        <DeployAgentSignIn
          accountId={account.id}
          currentInstanceId={account.teamId ?? null}
          environmentId={environmentId}
          provider={provider}
          onLinked={() => setRelinking(false)}
          onBusyChange={setBusy}
        />
      ) : null}
      <SettingsRow
        title={gt`Display name`}
        description={
          <T>
            Provider <Var>{providerName}</Var>
          </T>
        }
        control={
          <DraftInput
            size="sm"
            className="w-56"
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
        <SettingsRow
          title={gt`Use this account in`}
          control={
            <div className="space-y-3 py-2">
              <RadioGroup
                aria-label={gt`Use this account in`}
                value={account.profileIds.length === 0 ? "all" : "selected"}
                disabled={!canUpdate || busy}
                onValueChange={(value) =>
                  void update({
                    profileIds: value === "all" ? [] : defaultProfile ? [defaultProfile.id] : [],
                  })
                }
              >
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="all" />
                  <T>All profiles</T>
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Radio value="selected" />
                  <T>Only these profiles</T>
                </label>
              </RadioGroup>
              {account.profileIds.length > 0 ? (
                <div className="space-y-2 pl-6">
                  {profiles.map((profile) => {
                    const checked = validProfileIds.includes(profile.id);
                    return (
                      <label key={profile.id} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={checked}
                          disabled={!canUpdate || busy || (checked && validProfileIds.length === 1)}
                          onCheckedChange={(next) =>
                            void update({
                              profileIds: next
                                ? [...validProfileIds, profile.id]
                                : validProfileIds.filter((id) => id !== profile.id),
                            })
                          }
                        />
                        {profile.name}
                      </label>
                    );
                  })}
                  <p className="max-w-64 text-xs text-muted-foreground">
                    <T>Keep at least one profile selected, or choose All profiles.</T>
                  </p>
                </div>
              ) : null}
            </div>
          }
        />
      ) : null}
    </ProviderInstanceSettingsCard>
  );
}
