import { APP_REPOSITORY_URL } from "@t3tools/shared/appRepository";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, PluginCapability, PluginInfo, PluginState } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, type LucideIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useId } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { pluginCapabilityCopy, pluginCapabilityLabel } from "./pluginCapabilityCopy";
import { pluginInstallError } from "./pluginInstall.logic";
import { pluginConfiguration } from "./pluginPanels";
import { SettingsSearchTarget } from "./settingsLayout";

export type PluginStatus = PluginState | "setup" | "review" | "inactive";

export function bundledStatus(plugin: PluginInfo): PluginStatus {
  return plugin.origin === "bundled" &&
    ["test-vms", "instabox"].includes(plugin.manifest.id) &&
    plugin.state === "failed" &&
    plugin.message?.startsWith("Check plugins/" + plugin.manifest.id + "/config.json")
    ? "setup"
    : plugin.state;
}

export function ComputeGuide({ id }: { id: string }) {
  if (id !== "test-vms" && id !== "instabox") return null;
  return (
    <a
      href={`${APP_REPOSITORY_URL}/blob/main/docs/user/${id}.md`}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline underline-offset-2"
    >
      <T>Setup guide and example configuration</T>
    </a>
  );
}

const STATUS = {
  setup: { label: msg("Setup required"), dot: "bg-warning" },
  running: { label: msg("Running"), dot: "bg-success" },
  starting: { label: msg("Starting…"), dot: "bg-warning" },
  failed: { label: msg("Failed"), dot: "bg-destructive" },
  disabled: { label: msg("Disabled"), dot: "bg-muted-foreground" },
  review: { label: msg("Needs review"), dot: "bg-warning" },
  inactive: { label: msg("Inactive"), dot: "bg-muted-foreground" },
} satisfies Record<PluginStatus, { readonly label: string; readonly dot: string }>;

export function PluginStatusLabel({ status }: { readonly status: PluginStatus }) {
  const m = useMessages();
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATUS[status].dot)} />
      {m(STATUS[status].label)}
    </span>
  );
}

/** A plugin's own status line, or why it failed. */
export function PluginMessage({ plugin }: { readonly plugin: PluginInfo }) {
  const m = useMessages();
  if (!plugin.message || bundledStatus(plugin) === "setup") return null;
  return plugin.state === "failed" ? (
    <p role="alert" className="text-xs wrap-anywhere text-destructive">
      {m(pluginInstallError(plugin.message))}
    </p>
  ) : (
    <p role="status" className="text-xs wrap-anywhere text-muted-foreground">
      {plugin.message}
    </p>
  );
}

export function PluginPermissionList({
  capabilities,
  externalServices = [],
}: {
  readonly capabilities: ReadonlyArray<PluginCapability>;
  readonly externalServices?: ReadonlyArray<string>;
}) {
  const m = useMessages();
  return (
    <div className="space-y-4 text-sm">
      <section className="space-y-2">
        <h4 className="font-medium">
          <T>Permissions</T>
        </h4>
        {capabilities.length > 0 ? (
          <ul className="space-y-2.5">
            {capabilities.map((capability) => (
              <li key={capability}>
                <p>{m(pluginCapabilityLabel[capability])}</p>
                <p className="text-xs text-muted-foreground">
                  {m(pluginCapabilityCopy[capability])}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">
            <T>This plugin asks for no special permissions.</T>
          </p>
        )}
      </section>
      {externalServices.length > 0 ? (
        <section className="space-y-1">
          <h4 className="font-medium">
            <T>External services</T>
          </h4>
          <p className="text-xs wrap-anywhere text-muted-foreground select-text">
            {externalServices.join(", ")}
          </p>
        </section>
      ) : null}
    </div>
  );
}

/** Opens wherever a running plugin is configured; renders nothing when it has no settings. */
export function PluginConfigureButton({
  environmentId,
  plugin,
  onOpenRow,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginInfo;
  readonly onOpenRow: () => void;
}) {
  const gt = useGT();
  const configuration = pluginConfiguration(plugin);
  if (configuration === null) return null;
  const label = gt`Configure ${{ name: plugin.manifest.name }}`;
  return configuration === "deploy" ? (
    <Button
      size="sm"
      variant="outline"
      aria-label={label}
      render={<Link to="/settings/deploy" search={{ environmentId }} />}
    >
      <T>Configure</T>
    </Button>
  ) : (
    <Button size="sm" variant="outline" aria-label={label} onClick={onOpenRow}>
      <T>Configure</T>
    </Button>
  );
}

/** One plugin in Settings → Plugins: a summary with its controls, and details on demand. */
export function PluginRow({
  id,
  icon: Icon,
  name,
  status,
  meta,
  description,
  permissions = [],
  open,
  onOpenChange,
  actions,
  children,
  details,
}: {
  readonly id: string;
  readonly icon: LucideIcon;
  readonly name: string;
  readonly status: PluginStatus;
  readonly meta?: ReactNode;
  readonly description?: string | undefined;
  /** Summarized while the row is closed, for plugins that are not turned on. */
  readonly permissions?: ReadonlyArray<PluginCapability>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly actions: ReactNode;
  /** Shown whether or not the row is open. */
  readonly children?: ReactNode;
  readonly details: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const detailsId = useId();
  return (
    <SettingsSearchTarget id={`plugin-${id}`} className="space-y-2.5 px-3 py-3.5 text-sm sm:px-4">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={() => onOpenChange(!open)}
          className="group flex min-w-0 flex-[1_1_13rem] cursor-pointer items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
            <Icon aria-hidden className="size-4.5" />
          </span>
          <span className="min-w-0 space-y-1">
            <span className="flex items-center gap-1.5 font-medium">
              <span className="wrap-anywhere">{name}</span>
              <ChevronDownIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-180"
              />
            </span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <PluginStatusLabel status={status} />
              {meta}
            </span>
          </span>
        </button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-3">{actions}</div>
      </div>
      {description ? (
        <p
          className={cn(
            "text-xs leading-relaxed wrap-anywhere text-muted-foreground",
            !open && "line-clamp-2",
          )}
        >
          {description}
        </p>
      ) : null}
      {!open && permissions.length > 0 ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <ShieldIcon role="img" aria-label={gt`Permissions`} className="mt-0.5 size-3 shrink-0" />
          <span>{permissions.map((item) => m(pluginCapabilityLabel[item])).join(" · ")}</span>
        </p>
      ) : null}
      {children}
      {open ? (
        <div id={detailsId} className="space-y-4 rounded-lg bg-muted/40 p-3 wrap-anywhere">
          {details}
        </div>
      ) : null}
    </SettingsSearchTarget>
  );
}
