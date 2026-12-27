import { shareableMcpUrl } from "@t3tools/client-runtime/state/guest-share";
import { AuthMcpClientAccess, AuthRelayReadScope, type EnvironmentId } from "@t3tools/contracts";
import { relayWorking } from "@t3tools/shared/relaySetup";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironment, type EnvironmentPresentation } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ApprovalCode, CopyRow, useGrantableLevels } from "../mcp/McpApproval";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function GuestMcpShare({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const descriptor = environment?.serverConfig?.environment;
  const relay = useEnvironmentQuery(
    canReadRelay && descriptor?.capabilities.selfRelay
      ? serverEnvironment.relayStatus({ environmentId, input: {} })
      : null,
  );
  if (!environment || environment.connection.phase !== "connected" || !prepared) {
    return (
      <p className="text-sm">
        <T>Reconnect to this environment to share an MCP link.</T>
      </p>
    );
  }
  if (relay.isPending && !relay.data) {
    return (
      <p className="text-sm">
        <T>Checking for an address agents can reach…</T>
      </p>
    );
  }
  // An unlinked host can still have a manually configured public origin.
  const relayOrigin = relay.data
    ? !relay.data.linked || relayWorking(relay.data)
      ? relay.data.publicOrigin
      : null
    : (descriptor?.publicOrigin ?? prepared.descriptor?.publicOrigin ?? null);
  const url = shareableMcpUrl({
    relayOrigin,
    connectedHttpBaseUrl: prepared.httpBaseUrl,
    entry: environment.entry,
  });
  if (!url) {
    return (
      <p className="text-sm">
        <T>
          This environment needs an HTTPS address the other agent can reach. Set up a relay or
          connect over HTTPS.
        </T>
      </p>
    );
  }
  return (
    <>
      <CopyRow label={gt`MCP link`} value={url} />
      <p className="text-xs text-muted-foreground">
        <T>
          Add this URL as a remote MCP server with OAuth. Enter your approval code only on the
          sign-in page.
        </T>
      </p>
      <AgentApproval key={url} environment={environment} />
    </>
  );
}

function AgentApproval({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const [access, setAccess] = useState<AuthMcpClientAccess>("read-only");
  const denied = useGrantableLevels(environment);
  const reason = denied.get(access);
  const options = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">
          {gt`Agent access on ${{ environment: environment.label }}`}
        </span>
        <Select
          value={access}
          onValueChange={(next) => {
            if (next !== null) setAccess(next as AuthMcpClientAccess);
          }}
        >
          <SelectTrigger aria-label={gt`Agent access`}>
            <SelectValue>{m(accessConfig[access].label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {AuthMcpClientAccess.literals.map((level) => (
              <SelectItem key={level} value={level} disabled={denied.has(level)}>
                {m(accessConfig[level].label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <p className="text-xs text-muted-foreground">
        {reason ?? m(accessConfig[access].description)}
      </p>
    </>
  );
  return (
    <div className="space-y-3 border-t border-border pt-3">
      {reason === undefined ? (
        <ApprovalCode
          key={access}
          environmentId={environment.environmentId}
          name={environment.label}
          access={access}
        >
          {options}
        </ApprovalCode>
      ) : (
        options
      )}
    </div>
  );
}
