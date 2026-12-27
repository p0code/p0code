import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { HourglassIcon } from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { cancelIdleUpdates, type IdleUpdateWait, useIdleUpdateViews } from "./updateWhenIdle";

function waitLabel(wait: IdleUpdateWait, resolve: MessageResolver): string {
  if (typeof wait === "number") {
    return resolve(
      msg`${plural(
        { count: wait },
        {
          one: part`waiting for ${{ count: wait }} thread`,
          other: part`waiting for ${{ count: wait }} threads`,
        },
      )}`,
    );
  }
  switch (wait) {
    case "disconnected":
      return resolve(msg("not connected"));
    case "machines":
      return resolve(msg("restarts after the servers"));
    case "update":
      return resolve(msg("waiting for another update"));
    case "ready":
      return resolve(msg("starting soon"));
  }
}

/** Updates confirmed with "Update when idle", until they start or are cancelled. */
export function SidebarIdleUpdates({ className }: { readonly className?: string }) {
  const views = useIdleUpdateViews();
  const gt = useGT();
  const m = useMessages();
  if (views.length === 0) return null;
  return (
    <SidebarMenuItem className={className}>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              size="sm"
              variant="ghost-muted"
              aria-label={gt`${plural(
                { count: views.length },
                {
                  one: part`${{ count: views.length }} update waiting for idle`,
                  other: part`${{ count: views.length }} updates waiting for idle`,
                },
              )}`}
            />
          }
        >
          <HourglassIcon />
          <span className="tabular-nums">{views.length}</span>
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="sm">
          <div className="flex flex-col gap-2 text-xs">
            <span className="font-medium">
              <T>Update when idle</T>
            </span>
            <ul className="flex flex-col gap-2">
              {views.map(({ update, wait }) => (
                <li key={update.key} className="flex items-center justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate">{update.label}</span>
                    <span className="block text-muted-foreground tabular-nums">
                      {waitLabel(wait, m)}
                    </span>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={gt`Cancel the update of ${{ machine: update.label }}`}
                    onClick={() => cancelIdleUpdates(new Set([update.key]))}
                  >
                    <T>Cancel</T>
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
