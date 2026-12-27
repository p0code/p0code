import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RelayPort } from "@t3tools/contracts";
import { T, part, plural, useGT, useMessages } from "gt-react";

import { useNowSecond } from "~/hooks/useNowSecond";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";

/** The ports shared through the relay now. Sharing one starts in the Servers panel or the palette. */
export function RelayPortsSettings({
  environmentId,
  ports,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly ports: ReadonlyArray<RelayPort>;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  return (
    <FoldedSettingsSection
      id="relay-ports"
      title={gt`Ports shared through the relay`}
      summary={gt`${plural(
        { count: ports.length },
        {
          one: part`${{ count: ports.length }} port`,
          other: part`${{ count: ports.length }} ports`,
        },
      )}`}
    >
      {ports.map((entry) => (
        <RelayPortRow
          key={entry.port}
          environmentId={environmentId}
          entry={entry}
          onChanged={onChanged}
        />
      ))}
    </FoldedSettingsSection>
  );
}

function RelayPortRow({
  environmentId,
  entry,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: RelayPort;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const canOpen = useAtomValue(serverEnvironment.relayPortLink.permissionAtom(environmentId));
  const canStop = useAtomValue(serverEnvironment.relayUnexposePort.permissionAtom(environmentId));
  const portLink = useAtomCommand(serverEnvironment.relayPortLink);
  const unexpose = useAtomCommand(serverEnvironment.relayUnexposePort);
  const { port } = entry;
  if (entry.expiresAt <= nowMs) return null;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-sm font-medium">{gt`Port ${{ port }}`}</h3>
          <p className="break-all text-xs text-muted-foreground">{entry.origin}</p>
          <p className="text-xs text-muted-foreground">
            {entry.access === "private" ? gt`Paired devices only` : gt`Anyone with the link`}
            <span aria-hidden> · </span>
            {formatExpiresInLabel(new Date(entry.expiresAt).toISOString(), nowMs, m)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={!canOpen}
            aria-label={gt`Open port ${{ port }}`}
            onClick={async () => {
              const result = await portLink({ environmentId, input: { port } });
              if (result._tag === "Success")
                window.open(result.value.url, "_blank", "noopener,noreferrer");
            }}
          >
            <T context="verb, opens a page">Open</T>
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canStop}
            aria-label={gt`Stop sharing port ${{ port }}`}
            onClick={async () => {
              await unexpose({ environmentId, input: { port } });
              onChanged();
            }}
          >
            <T>Stop sharing</T>
          </Button>
        </div>
      </div>
    </div>
  );
}
