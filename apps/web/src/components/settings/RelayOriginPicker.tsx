import { AuthRelayReadScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";

export function RelayOriginPicker({
  environmentId,
  kind,
  value,
  onChange,
  disabled,
}: {
  environmentId: EnvironmentId;
  kind: "peerOrigins" | "deployOrigins";
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const allowed = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const status = useEnvironmentQuery(
    allowed ? serverEnvironment.relayStatus({ environmentId, input: {} }) : null,
  ).data;
  const available = (status?.connected ? status[kind] : undefined) ?? [];
  // Keep the manual option reachable if the relay disconnects during linking.
  const origins =
    kind === "deployOrigins" && value && !available.includes(value)
      ? [value, ...available]
      : available;
  if (!origins.length) return null;
  return (
    <label className="mb-2 block text-xs font-medium">
      {kind === "peerOrigins" ? gt`Relay environment` : gt`Relay deploy server`}
      <select
        className="mt-1.5 block h-8 w-full rounded-md border bg-background px-2 text-sm"
        disabled={disabled}
        value={origins.includes(value) ? value : ""}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{gt`Bring your own`}</option>
        {origins.map((origin) => (
          <option key={origin} value={origin}>
            {origin}
          </option>
        ))}
      </select>
    </label>
  );
}
