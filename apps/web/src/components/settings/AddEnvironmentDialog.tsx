import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import { T, useGT, useMessages, Var } from "gt-react";
import { readPairingAppLink } from "@t3tools/shared/remote";
import {
  ArrowLeftIcon,
  ChevronsLeftRightEllipsisIcon,
  CloudIcon,
  LinkIcon,
  PlusIcon,
  TerminalIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { m } from "~/i18n/messages";

import {
  connectPairing as connectPairingAtom,
  connectSshEnvironment as connectSshEnvironmentAtom,
} from "~/connection/onboarding";
import { type AddableMachine, useAddableMachines } from "~/state/addableMachines";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import { type EnvironmentPresentation } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom, serverEnvironment } from "~/state/server";
import { hostOf } from "~/state/t3Connect";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { AnimatedHeight } from "../AnimatedHeight";
import { Alert, AlertDescription } from "../ui/alert";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import { Button } from "../ui/button";
import { CommandShortcut } from "../ui/command";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import { AddableMachineList } from "./AddableMachineList";
import {
  formatDesktopSshConnectionError,
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  parseRemotePairingFields,
} from "./ConnectionsSettings.logic";
import { formatDesktopSshTarget } from "./EnvironmentRow";

const SSH_PROTOCOL_NAME = "SSH";
type ConnectionMode = "link" | "remote" | "tunnel" | "ssh";
const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

export function AddEnvironmentDialog({
  open,
  relayEnvironmentId,
  prefill: requestedPrefill = null,
  routeTarget,
  error,
  savedEnvironments,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  /** The environment whose self-hosted relay account is asked for other machines. */
  readonly relayEnvironmentId?: EnvironmentId | null;
  /** A machine the user chose elsewhere to pair with; they supply only the pairing code. */
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly routeTarget: EnvironmentPresentation | null;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });
  const requestConnectCode = useAtomCommand(serverEnvironment.t3ConnectPair, {
    reportFailure: false,
  });
  const requestLinkedCode = useAtomCommand(peerLinkEnvironment.pairClient, {
    reportFailure: false,
  });
  // A listed machine that needs a pairing code from the user.
  const [chosenMachine, setChosenMachine] = useState<AddEnvironmentPrefill | null>(null);
  const [connectingMachineId, setConnectingMachineId] = useState<EnvironmentId | null>(null);
  const prefill = requestedPrefill ?? chosenMachine;
  const listsMachines = prefill === null && routeTarget === null;
  const addable = useAddableMachines(relayEnvironmentId ?? null, open && listsMachines);
  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      const profile = environment.entry.profile;
      if (
        environment.entry.target._tag !== "SshConnectionTarget" ||
        Option.isNone(profile) ||
        profile.value._tag !== "SshConnectionProfile"
      ) {
        continue;
      }
      const target = profile.value.target;
      keys.add(target.alias);
      keys.add(formatDesktopSshTarget(target));
    }
    return keys;
  })();
  // Null until the user picks one: a known machine needs only its code, a new one a whole link.
  const [pickedMode, setSavedBackendMode] = useState<ConnectionMode | null>(null);
  const savedBackendMode = pickedMode ?? (listsMachines ? "link" : "remote");
  const [savedBackendLink, setSavedBackendLink] = useState("");
  const [savedBackendHost, setSavedBackendHost] = useState(requestedPrefill?.host ?? "");
  const [savedBackendPairingCode, setSavedBackendPairingCode] = useState("");
  const [savedBackendSshHost, setSavedBackendSshHost] = useState("");
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState("");
  const [savedBackendSshPort, setSavedBackendSshPort] = useState("");
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  const isSshDiscoveryActive = desktopBridge !== undefined && open && savedBackendMode === "ssh";
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  // The discovery atom is kept alive across dialog opens, so re-read SSH config
  // each time the SSH tab is shown; stale hosts stay visible while it refreshes.
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the SSH tab is shown
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);
  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(
    unsavedDiscoveredSshHosts,
    savedBackendSshHost,
  );
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      savedBackendSessionRef.current += 1;
      setSavedBackendMode(null);
      setChosenMachine(null);
      setConnectingMachineId(null);
      setSavedBackendLink("");
      setSavedBackendHost(requestedPrefill?.host ?? "");
      setSavedBackendPairingCode("");
      setSavedBackendSshHost("");
      setSavedBackendSshUsername("");
      setSavedBackendSshPort("");
    }
    onOpenChange(nextOpen);
  };
  const pairWithCode = (machine: AddableMachine, message: string | null) => {
    setChosenMachine({
      environmentId: machine.environmentId,
      label: machine.label ?? hostOf(machine.host),
      host: machine.host,
    });
    setSavedBackendMode(null);
    setSavedBackendHost(machine.host);
    setSavedBackendPairingCode("");
    onErrorChange(message);
  };
  const backToMachines = () => {
    setChosenMachine(null);
    setSavedBackendMode(null);
    setSavedBackendHost("");
    setSavedBackendPairingCode("");
    onErrorChange(null);
  };
  /** T3 Connect, or a full-access link, fetches the one-time code. Otherwise the user enters one. */
  const connectMachine = async (machine: AddableMachine) => {
    const viaConnect = machine.source === "t3-connect";
    const via = viaConnect ? addable.bridgeEnvironmentId : (relayEnvironmentId ?? null);
    if (via === null) {
      pairWithCode(machine, null);
      return;
    }
    const session = savedBackendSessionRef.current;
    const request = { environmentId: via, input: { environmentId: machine.environmentId } };
    setIsAddingSavedBackend(true);
    setConnectingMachineId(machine.environmentId);
    onErrorChange(null);
    let code: { readonly host: string; readonly pairingCode: string } | null = null;
    let failure: unknown = null;
    if (viaConnect) {
      const issued = await requestConnectCode(request);
      if (issued._tag === "Success") code = issued.value;
      else if (!isAtomCommandInterrupted(issued)) failure = squashAtomCommandFailure(issued);
    } else {
      // Fails when this environment holds no link to that machine, which is not an error here.
      const issued = await requestLinkedCode(request);
      if (issued._tag === "Success" && issued.value.type === "credential") {
        code = { host: machine.host, pairingCode: issued.value.credential };
      }
    }
    const isCurrent = session === savedBackendSessionRef.current;
    if (code !== null && isCurrent) {
      const result = await connectPairing({
        ...code,
        expectedEnvironmentId: machine.environmentId,
      });
      if (result._tag === "Success") {
        setIsAddingSavedBackend(false);
        if (session !== savedBackendSessionRef.current) return;
        handleOpenChange(false);
        toastManager.add({ type: "success", title: gt`Environment connected` });
        return;
      }
      if (!isAtomCommandInterrupted(result)) failure = squashAtomCommandFailure(result);
    }
    setIsAddingSavedBackend(false);
    if (session !== savedBackendSessionRef.current) return;
    setConnectingMachineId(null);
    pairWithCode(
      machine,
      failure === null
        ? null
        : failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Automatic pairing failed. Retry or use a pairing code from the other machine.`,
    );
  };
  const connectSavedBackendSshTarget = async (target: DesktopSshEnvironmentTarget) => {
    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const expected = routeTarget ?? prefill;
    const result = await connectSshEnvironment({
      target,
      label: "",
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (session === savedBackendSessionRef.current && !isAtomCommandInterrupted(result)) {
        pipe(squashAtomCommandFailure(result), formatDesktopSshConnectionError, onErrorChange);
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: routeTarget ? gt`Route added` : gt`Environment connected`,
      description: routeTarget
        ? gt`${{ environment: routeTarget.label }} can now be reached over SSH ${{ host: target.alias }}.`
        : gt`${{ host: target.alias }} is ready over an SSH-managed tunnel.`,
    });
    setIsAddingSavedBackend(false);
  };

  const handleAddSavedBackend = async () => {
    if (savedBackendMode === "ssh") {
      let target: DesktopSshEnvironmentTarget;
      try {
        target = parseManualDesktopSshTarget({
          host: savedBackendSshHost,
          username: savedBackendSshUsername,
          port: savedBackendSshPort,
        });
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error));
        return;
      }

      await connectSavedBackendSshTarget(target);
      return;
    }

    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const session = savedBackendSessionRef.current;
    let remotePairingInput: ReturnType<typeof parseRemotePairingFields>;
    const usesLink = savedBackendMode !== "remote";
    const link = usesLink
      ? parsePairingUrlFields(readPairingAppLink(savedBackendLink.trim()) ?? savedBackendLink)
      : null;
    if (usesLink && link === null) {
      onErrorChange(gt`That link has no pairing code. Paste the whole link, or use Host and code.`);
      setIsAddingSavedBackend(false);
      return;
    }
    try {
      remotePairingInput =
        link ??
        parseRemotePairingFields({
          host: savedBackendHost,
          pairingCode: savedBackendPairingCode,
        });
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to add backend.`;
      onErrorChange(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add backend`,
          description: message,
        }),
      );
      setIsAddingSavedBackend(false);
      return;
    }

    const expected = routeTarget ?? prefill;
    const result = await connectPairing({
      ...remotePairingInput,
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const message =
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to add backend.`;
        onErrorChange(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add backend`,
            description: message,
          }),
        );
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add(
      routeTarget
        ? {
            type: "success",
            title: gt`Route added`,
            description: gt`${{ environment: routeTarget.label }} now has another way to connect.`,
          }
        : {
            type: "success",
            title: gt`Backend added`,
            description: gt`The environment is saved and will reconnect on app startup.`,
          },
    );
    setIsAddingSavedBackend(false);
  };

  const handleSavedBackendSshFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && savedBackendSshHost.trim().length > 0) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isAddingSavedBackend || !desktopBridge) return;

    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    setSavedBackendSshHost(target.alias);
    let resolved: DesktopSshEnvironmentTarget;
    try {
      resolved = await desktopBridge.resolveSshHost(target.alias);
    } catch (error) {
      if (session === savedBackendSessionRef.current) {
        onErrorChange(formatDesktopSshConnectionError(error));
      }
      setIsAddingSavedBackend(false);
      return;
    }
    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    if (target.port !== null) resolved = { ...resolved, port: target.port };
    setSavedBackendSshUsername(resolved.username ?? "");
    setSavedBackendSshPort(resolved.port === null ? "" : String(resolved.port));
    await connectSavedBackendSshTarget(resolved);
  };

  const handleSavedBackendSshHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isSshHostPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isSshHostPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlightedSshHost =
      isSshHostPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlightedSshHost &&
      event.key === "Enter" &&
      savedBackendSshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSavedBackendHostChange = (value: string) => {
    const parsedPairingUrl = parsePairingUrlFields(readPairingAppLink(value.trim()) ?? value);
    if (parsedPairingUrl) {
      setSavedBackendHost(parsedPairingUrl.host);
      setSavedBackendPairingCode(parsedPairingUrl.pairingCode);
      return;
    }
    setSavedBackendHost(value);
  };
  const renderConnectionModeCard = (input: {
    readonly mode: ConnectionMode;
    readonly title: string;
    readonly description: string;
    readonly icon?: ReactNode;
  }) => {
    const selected = savedBackendMode === input.mode;
    return (
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "group flex items-start gap-3 rounded-lg border p-3 text-left",
          selected
            ? "border-primary/50 bg-primary/5 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:-outline-offset-4"
            : "border-border/60 hover:bg-muted/40",
        )}
        disabled={isAddingSavedBackend}
        onClick={() => {
          if (!selected) onErrorChange(null);
          setSavedBackendMode(input.mode);
        }}
      >
        {input.icon ? (
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
              selected
                ? "border-primary/30 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground group-hover:text-foreground",
            )}
          >
            {input.icon}
          </span>
        ) : null}
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">{input.title}</span>
          <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
            {input.description}
          </span>
        </span>
      </button>
    );
  };

  const renderRemoteFields = () => (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Host</T>
          </span>
          <Input
            value={savedBackendHost}
            onChange={(event) => handleSavedBackendHostChange(event.target.value)}
            placeholder="backend.example.com"
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            value={savedBackendPairingCode}
            onChange={(event) => setSavedBackendPairingCode(event.target.value)}
            placeholder={gt`PAIRCODE`}
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
      </div>
      <div>
        <span className="mt-1 block text-2xs text-muted-foreground">
          <T>Paste a full pairing URL here to fill both fields automatically.</T>
        </span>
      </div>
    </div>
  );
  const renderLinkFields = () => (
    <div className="space-y-3">
      {savedBackendMode === "tunnel" ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>
            On the other machine, turn on its tunnel plugin and create a pairing link. For the
            Cloudflare Tunnel plugin, run <code>p0 pair --cloudflare</code>. Cloudflare can read
            traffic through its tunnel.
          </T>
        </p>
      ) : null}
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Pairing link</T>
        </span>
        <Input
          value={savedBackendLink}
          onChange={(event) => setSavedBackendLink(event.target.value)}
          placeholder="https://backend.example.com/pair#token=…"
          disabled={isAddingSavedBackend}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      {savedBackendMode === "link" ? (
        <p className="text-2xs text-muted-foreground">
          <T>
            Create one on the other machine in Settings → Sharing & access, or run{" "}
            <code>p0 pair</code>.
          </T>
        </p>
      ) : null}
    </div>
  );
  const renderRemoteModeBody = () => (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!isAddingSavedBackend) void handleAddSavedBackend();
      }}
    >
      {savedBackendMode === "remote" ? renderRemoteFields() : renderLinkFields()}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" variant="outline" className="w-full" disabled={isAddingSavedBackend}>
        <PlusIcon className="size-3.5" />
        {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
      </Button>
    </form>
  );
  const renderSshFields = () => (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="block">
          <label
            htmlFor="saved-backend-ssh-host"
            className="mb-1.5 block text-xs font-medium text-foreground"
          >
            <T>SSH host or alias</T>
          </label>
          <Autocomplete
            items={filteredDiscoveredSshHosts}
            itemToStringValue={sshHostSuggestionValue}
            mode="none"
            openOnInputClick
            open={sshHostSuggestionsOpen}
            onOpenChange={setSshHostSuggestionsOpen}
            onItemHighlighted={(target) => {
              highlightedSshHostRef.current = target;
            }}
            value={savedBackendSshHost}
            onValueChange={(value, eventDetails) => {
              setSavedBackendSshHost(value);
              if (eventDetails.reason !== "item-press") return;

              const target = filteredDiscoveredSshHosts.find(
                (host) => sshHostSuggestionValue(host) === value,
              );
              if (target) void handleSelectSshHostSuggestion(target);
            }}
          >
            <AutocompleteInput
              id="saved-backend-ssh-host"
              onKeyDown={handleSavedBackendSshHostKeyDown}
              placeholder={gt`Search hosts or type devbox`}
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
            {hasSshHostSuggestionContent ? (
              <AutocompletePopup>
                {isLoadingDiscoveredSshHosts ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    <T>Loading hosts…</T>
                  </div>
                ) : filteredDiscoveredSshHosts.length > 0 ? (
                  <AutocompleteList scrollAreaClassName="max-h-72">
                    {filteredDiscoveredSshHosts.map((target, index) => {
                      const address = formatDesktopSshTarget(target);
                      const shortcutCommand = index < 9 ? threadJumpCommandForIndex(index) : null;
                      const shortcutLabel = shortcutCommand
                        ? shortcutLabelForCommand(keybindings, shortcutCommand, navigator.platform)
                        : null;
                      return (
                        <AutocompleteItem
                          key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                          value={target}
                          className="h-8 min-h-8 whitespace-nowrap"
                        >
                          <span className="min-w-0 truncate text-sm font-medium">
                            {target.alias}
                          </span>
                          {address !== target.alias ? (
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {address}
                            </span>
                          ) : (
                            <span className="flex-1" />
                          )}
                          {target.zeroTier ? (
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {"ZeroTier"}
                            </span>
                          ) : null}
                          {shortcutLabel ? (
                            <CommandShortcut className="shrink-0">{shortcutLabel}</CommandShortcut>
                          ) : null}
                        </AutocompleteItem>
                      );
                    })}
                  </AutocompleteList>
                ) : (
                  <AutocompleteEmpty className="break-all">
                    <T>
                      No hosts match "<Var>{savedBackendSshHost.trim()}</Var>".
                    </T>
                  </AutocompleteEmpty>
                )}
              </AutocompletePopup>
            ) : null}
          </Autocomplete>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Username</T>
            </span>
            <Input
              value={savedBackendSshUsername}
              onChange={(event) => setSavedBackendSshUsername(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="root"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Port</T>
            </span>
            <Input
              value={savedBackendSshPort}
              onChange={(event) => setSavedBackendSshPort(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="22"
              inputMode="numeric"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
        </div>
        {error || discoveredSshHostsError ? (
          <Alert variant="error">
            <AlertDescription>{error ?? discoveredSshHostsError}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          variant="outline"
          className="w-full"
          disabled={isAddingSavedBackend}
          onClick={() => void handleAddSavedBackend()}
        >
          <PlusIcon className="size-3.5" />
          {isAddingSavedBackend ? gt`Adding…` : routeTarget ? gt`Add route` : gt`Add environment`}
        </Button>
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button size="xs" variant="ghost-muted" aria-label={gt`Add environment`}>
                  <PlusIcon className="size-3" />
                  <span>
                    <T>Add environment</T>
                  </span>
                </Button>
              }
            />
          }
        />
        <TooltipPopup side="top">
          <T>Add environment</T>
        </TooltipPopup>
      </Tooltip>
      <DialogPopup className="max-h-[80dvh] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {routeTarget
              ? gt`Add a route to ${{ environment: routeTarget.label }}`
              : prefill
                ? gt`Connect to ${{ environment: prefill.label }}`
                : gt`Add Environment`}
          </DialogTitle>
          <DialogDescription>
            {routeTarget
              ? gt`Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.`
              : prefill
                ? gt`Create a pairing code on ${{ environment: prefill.label }}, in its Settings → Sharing & access or with \`p0 auth pairing create\`, and enter it here.`
                : gt`Pick one of your machines, or connect another one.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {listsMachines ? (
              <AddableMachineList
                {...addable}
                connectingId={connectingMachineId}
                disabled={isAddingSavedBackend}
                onSelect={(machine) => void connectMachine(machine)}
              />
            ) : null}
            {chosenMachine ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={isAddingSavedBackend}
                onClick={backToMachines}
              >
                <ArrowLeftIcon />
                {gt`Back to your machines`}
              </Button>
            ) : null}
            {listsMachines ? (
              <h3 className="text-sm font-medium text-foreground">
                <T>Other ways to connect</T>
              </h3>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              {renderConnectionModeCard({
                mode: "link",
                title: gt`Pairing link`,
                description: gt`Paste a setup link or URL from the other machine.`,
                icon: <LinkIcon aria-hidden className="size-4" />,
              })}
              {renderConnectionModeCard({
                mode: "remote",
                title: gt`Host and code`,
                description: gt`Enter a backend host and pairing code.`,
                icon: <ChevronsLeftRightEllipsisIcon aria-hidden className="size-4" />,
              })}
              {renderConnectionModeCard({
                mode: "tunnel",
                title: gt`Tunnel or plugin`,
                description: gt`Use a link from Cloudflare Tunnel or another plugin.`,
                icon: <CloudIcon aria-hidden className="size-4" />,
              })}
              {desktopBridge
                ? renderConnectionModeCard({
                    mode: "ssh",
                    title: SSH_PROTOCOL_NAME,
                    description: gt`Use local SSH config, agent, and tunnels for the backend.`,
                    icon: <TerminalIcon aria-hidden className="size-4" />,
                  })
                : null}
            </div>
            <AnimatedHeight>
              {savedBackendMode === "ssh" ? renderSshFields() : renderRemoteModeBody()}
            </AnimatedHeight>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
