import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import {
  ChevronRightIcon,
  MonitorIcon,
  ServerIcon,
  TriangleAlertIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part, Var } from "gt-react";
import { Fragment, type RefObject, useRef } from "react";

import { environmentThreadShells } from "~/state/threads";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { SkillManager } from "../settings/SkillManager";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ScrollArea } from "../ui/scroll-area";
import {
  deployServerKey,
  isSkippedUpdateRow,
  type RestartingMachine,
  type UpdateEverythingRow,
} from "./updateEverything.logic";

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

const runningThreadCountAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    environmentIds
      .split("\n")
      .filter((id) => id !== "")
      .reduce(
        (count, id) =>
          count +
          get(environmentThreadShells.environmentThreadsAtom(EnvironmentId.make(id))).filter(
            (thread) => isRunning(thread.status),
          ).length,
        0,
      ),
  ).pipe(Atom.withLabel(`update-everything-running-threads:${environmentIds}`)),
);

interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly version: string | null;
  /** `version` is where servers move to; this app has no update in this run. */
  readonly serversOnly?: boolean;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  readonly restarts: ReadonlyArray<RestartingMachine>;
  readonly onConfirm: () => void;
  /** Overrides the "Update N machines?" title, for an update-track switch. */
  readonly title?: string;
  readonly confirmLabel?: string;
  readonly notes?: ReadonlyArray<string>;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  /** Machines are still looking for provider updates, so more rows can appear. */
  readonly checking?: boolean;
}

type UpdateEverythingDialogContentProps = Omit<
  UpdateEverythingDialogProps,
  "open" | "onOpenChange"
> & {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
};

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  ...content
}: UpdateEverythingDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <AlertDialogPopup
        className="sm:max-w-2xl"
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <UpdateEverythingDialogContent {...content} cancelRef={cancelRef} />
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

function UpdateEverythingDialogContent({
  version,
  serversOnly = false,
  providerCount,
  rows,
  restarts,
  onConfirm,
  cancelRef,
  title,
  confirmLabel,
  notes = [],
  disabledReason = null,
  busy = false,
  confirmDisabled = false,
  checking = false,
}: UpdateEverythingDialogContentProps) {
  const gt = useGT();
  const m = useMessages();
  const stopped = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => !machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const continuing = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const running = stopped + continuing;
  const restarting = new Set(restarts.map((machine) => machine.environmentId));
  const updating = rows.filter((row) => row.app !== null || row.providers.length > 0);
  const deployServers = rows.flatMap((row) => (row.deployServer ? [row.deployServer] : []));
  const deployServersLabel = gt`Deploy servers`;
  const updateCount =
    updating.length + deployServers.filter((host) => host.skipped === null).length;
  const skipped = rows.filter((row) => row.skipped !== null && row.deployServer === undefined);
  const hasNothingToUpdate = title === undefined && updateCount === 0;
  const hasBody = notes.length > 0 || rows.length > 0;

  return (
    <>
      <AlertDialogHeader className="shrink-0">
        <AlertDialogTitle>
          {title ??
            (updateCount === 0
              ? checking
                ? gt`Checking for updates…`
                : rows.some(isSkippedUpdateRow)
                  ? gt`Nothing to update`
                  : gt`Up to date`
              : deployServers.some((host) => host.skipped === null)
                ? gt`Review updates`
                : gt`${plural(
                    { count: updateCount },
                    {
                      one: part`Update ${{ count: updateCount }} machine?`,
                      other: part`Update ${{ count: updateCount }} machines?`,
                    },
                  )}`)}
        </AlertDialogTitle>
        {!hasNothingToUpdate ? (
          <AlertDialogDescription>
            {version === null ? null : serversOnly ? (
              // The release servers move to; this app is not updating in this run, and a desktop
              // host installs its own track's newest, so it is left out of this version.
              <T>
                Servers to{" "}
                <span className="font-mono text-xs">
                  <Var>{version}</Var>
                </span>
              </T>
            ) : (
              <>
                p0code <span className="font-mono text-xs">{version}</span>
              </>
            )}
            {version !== null && providerCount > 0 ? " · " : null}
            {providerCount > 0
              ? gt`${plural(
                  { count: providerCount },
                  {
                    one: part`${{ count: providerCount }} provider update`,
                    other: part`${{ count: providerCount }} provider updates`,
                  },
                )}`
              : null}
            {checking ? (
              <span role="status" className="mt-1 flex items-center gap-1.5 text-xs">
                <LoaderCircleIcon aria-hidden className="size-3 motion-safe:animate-spin" />
                {gt`Checking for more…`}
              </span>
            ) : null}
          </AlertDialogDescription>
        ) : null}
      </AlertDialogHeader>
      {hasBody ? (
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-3 px-6 pb-4">
            {notes.map((note) => (
              <p key={note} className="text-muted-foreground text-sm">
                {note}
              </p>
            ))}
            {updating.length > 0 ? (
              <section>
                <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                  <T>Machines</T> · {updating.length}
                </h3>
                <ul className="divide-y divide-border/60">
                  {updating.map((row) => {
                    const Icon = row.app === "server" ? ServerIcon : MonitorIcon;
                    return (
                      <li
                        key={row.environmentId ?? "this-app"}
                        className="flex items-start gap-3 py-3"
                      >
                        <Icon
                          aria-hidden
                          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                            <span className="min-w-0 font-medium wrap-anywhere">{row.label}</span>
                            {row.app !== null ? (
                              <span className="text-xs text-primary">
                                {row.label === m(APP_LABELS[row.app])
                                  ? "p0code"
                                  : m(APP_LABELS[row.app])}
                                {row.app === "this-app" ? (
                                  <>
                                    {" "}
                                    ·{" "}
                                    <span>
                                      <T>restarts last</T>
                                    </span>
                                  </>
                                ) : null}
                              </span>
                            ) : row.skipped !== null ? (
                              <span className="text-xs text-muted-foreground">
                                {"p0code"} · <T>Skipped</T>
                              </span>
                            ) : null}
                            {row.environmentId !== null && restarting.has(row.environmentId) ? (
                              <RunningThreads environmentId={row.environmentId} />
                            ) : null}
                          </div>
                          {row.providers.length ? (
                            <ul
                              aria-label={gt`Providers`}
                              className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground"
                            >
                              {row.providers.map((provider) => (
                                <li
                                  key={provider}
                                  className="wrap-anywhere border-l border-border pl-2 first:border-0 first:pl-0"
                                >
                                  {provider}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
            {deployServers.length > 0 ? (
              <section aria-label={deployServersLabel}>
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {deployServersLabel}
                </p>
                <ul>
                  {deployServers.map((host) => (
                    <li
                      key={deployServerKey(host)}
                      className="relative border-b border-border/60 py-3 pl-7 last:border-b-0"
                    >
                      <ServerIcon
                        aria-hidden
                        className="absolute left-0 top-3.5 size-4 text-muted-foreground"
                      />
                      <p className="wrap-anywhere text-sm font-medium">{host.host}</p>
                      <p className="mt-1 flex flex-wrap items-baseline gap-x-2 wrap-anywhere font-mono text-xs text-muted-foreground">
                        <span>{host.version ?? gt`Unknown`}</span>
                        <span>→</span>
                        <span className="text-foreground">{host.targetVersion}</span>
                      </p>
                      {host.skipped !== null ? (
                        <p className="mt-0.5 wrap-anywhere text-muted-foreground text-xs">
                          {gt`Skipped`}: {host.skipped}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {rows.map((row) =>
              row.environmentId && !row.deployServer ? (
                <SkillManager
                  key={row.environmentId}
                  environmentId={row.environmentId}
                  updateLabel={row.label}
                />
              ) : null,
            )}
            {skipped.length > 0 ? (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground data-panel-open:[&_svg]:rotate-90">
                  <ChevronRightIcon className="size-3.5 transition-transform" aria-hidden />
                  {gt`${plural(
                    { count: skipped.length },
                    {
                      one: part`${{ count: skipped.length }} skipped`,
                      other: part`${{ count: skipped.length }} skipped`,
                    },
                  )}`}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground text-xs">
                    {skipped.map((row) => (
                      <Fragment key={row.environmentId ?? "this-app"}>
                        <span className="max-w-32 min-w-0 wrap-anywhere">{row.label}</span>
                        <span className="wrap-anywhere">{row.skipped}</span>
                      </Fragment>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
          </div>
        </ScrollArea>
      ) : null}
      {disabledReason !== null ? (
        <p role="alert" className="px-6 pb-4 text-sm text-destructive">
          {disabledReason}
        </p>
      ) : running > 0 ? (
        <p
          role="status"
          className="mx-6 mb-4 flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2.5 text-sm"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          {stopped === 0
            ? gt`${plural(
                { count: running },
                {
                  one: part`${{ count: running }} running thread will be interrupted and can resume after the restart.`,
                  other: part`${{ count: running }} running threads will be interrupted and can resume after the restart.`,
                },
              )}`
            : continuing === 0
              ? gt`${plural(
                  { count: running },
                  {
                    one: part`${{ count: running }} running thread will be interrupted.`,
                    other: part`${{ count: running }} running threads will be interrupted.`,
                  },
                )}`
              : `${gt`${plural(
                  { count: running },
                  {
                    one: part`${{ count: running }} running thread will be interrupted.`,
                    other: part`${{ count: running }} running threads will be interrupted.`,
                  },
                )}`} ${gt`${plural(
                  { count: continuing },
                  {
                    one: part`${{ count: continuing }} can resume after the restart.`,
                    other: part`${{ count: continuing }} can resume after the restart.`,
                  },
                )}`}`}
        </p>
      ) : null}
      <AlertDialogFooter>
        <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button
          disabled={disabledReason !== null || busy || confirmDisabled || hasNothingToUpdate}
          onClick={onConfirm}
        >
          {confirmLabel ?? gt({ context: "verb, confirms the update" })`Update`}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function RunningThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const count = useAtomValue(runningThreadCountAtom(environmentId));
  const gt = useGT();
  return count > 0 ? (
    <span className="ml-auto whitespace-nowrap rounded-md bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
      {gt`${plural(
        { count: count },
        {
          one: part`${{ count }} running`,
          other: part`${{ count }} running`,
        },
      )}`}
    </span>
  ) : null;
}
