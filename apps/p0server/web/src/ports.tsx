import { Plus } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  api,
  type AppView,
  type PortGrantToken,
  type PortRequest,
  type PortsView,
  usePoll,
} from "./api";
import { portProblem, publicPortProblem } from "./format";
import {
  Ago,
  Badge,
  Button,
  Card,
  CopyButton,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  Note,
  useAction,
  useFeedback,
} from "./ui";

const REQUESTS = "/api/portal/port-requests";
const GRANTS = "/api/portal/port-grants";

const RESULTS: Record<PortRequest["status"], string> = {
  pending: "Waiting for review",
  applied: "Applied",
  denied: "Denied",
  failed: "Failed",
  expired: "Expired",
  cancelled: "Cancelled",
};

/** What a person must know before a port opens, for requests and for their own changes alike. */
function OpenWarning({
  app,
  hostPort,
  containerPort,
}: {
  app: AppView | undefined;
  hostPort: number;
  containerPort: number;
}) {
  return (
    <>
      <p className="font-medium text-bad">
        Anyone who can reach this server can connect to port {hostPort}. Traffic goes straight to
        port {containerPort} in the container. HTTPS, the WAF, CrowdSec and sign-in do not apply.
      </p>
      {app?.port === containerPort ? (
        <p className="font-medium text-bad">
          This is also the app’s web port, so visitors can use the site without those protections.
        </p>
      ) : null}
      <p>
        The app itself must require a login and encrypt its traffic. An MQTT broker, for example,
        needs passwords, and port 1883 is not encrypted.
      </p>
      <p>
        Docker’s own rules can let this port through ufw. A cloud firewall may still block it. The
        port stays open across deploys and rollbacks, whatever image the app runs, until you close
        it.
      </p>
      <p>The app restarts and may be offline until it is ready. A stopped app starts.</p>
    </>
  );
}

function CloseWarning({ hostPort }: { hostPort: number }) {
  return (
    <>
      <p>Clients using port {hostPort} are disconnected.</p>
      <p>
        The app restarts and may be offline until it is ready. A stopped app starts. If it cannot
        start again, the change is undone. To cut off access at once, stop the app.
      </p>
    </>
  );
}

function RequestRow({
  request,
  app,
  onDone,
}: {
  request: PortRequest;
  app: AppView | undefined;
  onDone: () => void;
}) {
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const open = request.action === "open";
  const change = open
    ? `Open public port ${request.hostPort} to container port ${request.containerPort}`
    : `Close public port ${request.hostPort}`;

  const decide = async (decision: "approve" | "deny") => {
    if (decision === "approve") {
      const ok = await confirm({
        title: `${open ? "Open" : "Close"} port ${request.hostPort} for ${request.app}?`,
        body: open ? (
          <OpenWarning
            app={app}
            hostPort={request.hostPort}
            containerPort={request.containerPort}
          />
        ) : (
          <CloseWarning hostPort={request.hostPort} />
        ),
        action: open ? "Open port and restart" : "Close port and restart",
        danger: true,
      });
      if (!ok) return;
    }
    await run(
      decision,
      () => api(`${REQUESTS}/${request.id}`, { decision }),
      decision === "deny"
        ? "Request denied"
        : `${open ? "Opened" : "Closed"} port ${request.hostPort}`,
      { silentErrorToast: true },
    );
    // A failed change also ends the request.
    onDone();
  };

  return (
    <div className="space-y-2 border-t border-line p-4 first:border-t-0">
      <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <p className="font-medium">{change}</p>
          <p className="break-words text-muted">
            {request.requestedBy}, <Ago at={request.createdAt} />
          </p>
          {request.reason ? (
            <p className="mt-1 break-words">
              <span className="text-muted">Reason given by the client: </span>
              {request.reason}
            </p>
          ) : null}
          {request.error ? <p className="mt-1 break-words text-bad">{request.error}</p> : null}
        </div>
        {request.status === "pending" ? (
          <div className="flex gap-2">
            <Button disabled={!!busy} busy={busy === "deny"} onClick={() => void decide("deny")}>
              Deny
            </Button>
            <Button
              variant="primary"
              disabled={!!busy}
              busy={busy === "approve"}
              onClick={() => void decide("approve")}
            >
              Review and approve
            </Button>
          </div>
        ) : (
          <Badge>
            {RESULTS[request.status]}
            {request.decidedBy ? ` by ${request.decidedBy}` : ""}
          </Badge>
        )}
      </div>
    </div>
  );
}

export function PortsTab({
  name,
  app,
  onChanged,
}: {
  name: string;
  app: AppView | undefined;
  onChanged: () => void;
}) {
  const path = `/api/portal/apps/${encodeURIComponent(name)}/ports`;
  const { data, error, reload } = usePoll<PortsView>(path, 10000);
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const [host, setHost] = useState("");
  const [container, setContainer] = useState("");
  const hostProblem = host ? publicPortProblem(host) : undefined;
  const containerProblem = container ? portProblem(container) : undefined;
  const refresh = () => {
    reload();
    onChanged();
  };

  const change = async (action: "open" | "close", hostPort: number, containerPort: number) => {
    const open = action === "open";
    const ok = await confirm({
      title: `${open ? "Open" : "Close"} port ${hostPort} for ${name}?`,
      body: open ? (
        <OpenWarning app={app} hostPort={hostPort} containerPort={containerPort} />
      ) : (
        <CloseWarning hostPort={hostPort} />
      ),
      action: open ? "Open port and restart" : "Close port and restart",
      danger: true,
    });
    if (!ok) return;
    await run(
      `${action}-${hostPort}`,
      async () => {
        await api(path, { action, hostPort, containerPort });
        if (open) {
          setHost("");
          setContainer("");
        }
        refresh();
      },
      `${open ? "Opened" : "Closed"} port ${hostPort}`,
      { silentErrorToast: true },
    );
  };

  if (!data) return error ? <ErrorNote message={error} onRetry={reload} /> : <Loading />;
  const pending = data.requests.filter((request) => request.status === "pending");
  const decided = data.requests.filter((request) => request.status !== "pending");
  return (
    <div className="space-y-4">
      <ErrorNote message={error} onRetry={reload} />
      {pending.length ? (
        <Card title="Waiting for your review">
          {pending.map((request) => (
            <RequestRow key={request.id} request={request} app={app} onDone={refresh} />
          ))}
        </Card>
      ) : null}
      <Card title="Public TCP ports">
        <div className="space-y-3 p-4">
          <p className="text-muted">
            For protocols other than HTTP, such as MQTT on port 1883. These ports skip HTTPS, the
            WAF, CrowdSec and sign-in. The website does not need one.
          </p>
          <ErrorNote message={failure?.message} output={failure?.output} onDismiss={clearFailure} />
          {data.open.map((port) => (
            <div key={port.hostPort} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="font-mono text-[13px] break-all">{port.address}</p>
                <p className="text-xs text-muted">Container port {port.containerPort}, TCP, IPv4</p>
              </div>
              <Button
                disabled={!!busy}
                busy={busy === `close-${port.hostPort}`}
                onClick={() => void change("close", port.hostPort, port.containerPort)}
              >
                Close port
              </Button>
            </div>
          ))}
          {data.open.length ? null : <p>No public ports are open.</p>}
          <form
            className="space-y-3 border-t border-line pt-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!host || hostProblem || containerProblem || busy) return;
              void change("open", Number(host), Number(container || host));
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Public port" error={hostProblem} hint="1024 to 65535.">
                <input
                  className={inputClass}
                  inputMode="numeric"
                  value={host}
                  aria-invalid={hostProblem ? true : undefined}
                  onChange={(event) => setHost(event.target.value.trim())}
                  placeholder="1883"
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Container port"
                error={containerProblem}
                hint="Leave empty to use the same number."
              >
                <input
                  className={inputClass}
                  inputMode="numeric"
                  value={container}
                  aria-invalid={containerProblem ? true : undefined}
                  onChange={(event) => setContainer(event.target.value.trim())}
                  placeholder={host || "1883"}
                  autoComplete="off"
                />
              </Field>
            </div>
            <Button
              type="submit"
              disabled={!host || !!hostProblem || !!containerProblem || !!busy}
              busy={!!busy?.startsWith("open-")}
            >
              <Plus className="size-3.5" />
              Open port
            </Button>
          </form>
        </div>
      </Card>
      {decided.length ? (
        <Card title="Past requests">
          {decided.map((request) => (
            <RequestRow key={request.id} request={request} app={app} onDone={refresh} />
          ))}
        </Card>
      ) : null}
    </div>
  );
}

/** Points to waiting requests from every page. */
export function PendingPorts() {
  const { data } = usePoll<PortRequest[]>(REQUESTS, 15000);
  if (!data?.length) return null;
  const apps = [...new Set(data.map((request) => request.app))];
  return (
    <Note
      tone="warn"
      title={data.length === 1 ? "A port request needs review" : "Port requests need review"}
    >
      {apps.map((name, index): ReactNode => (
        <span key={name}>
          {index ? ", " : null}
          <a
            href={`#/apps/${encodeURIComponent(name)}/ports`}
            className="text-accent hover:underline"
          >
            {name}
          </a>
        </span>
      ))}
    </Note>
  );
}

export function PortTrustCard() {
  const { data, error, reload } = usePoll<PortGrantToken[]>(GRANTS, 30000);
  const [created, setCreated] = useState<PortGrantToken & { grant: string }>();
  const { busy, run } = useAction();
  const { confirm } = useFeedback();

  const toggle = async (token: PortGrantToken) => {
    const trusted = !token.trusted;
    const label = token.label || token.id;
    if (
      trusted &&
      !(await confirm({
        title: `Let ${label} change ports without review?`,
        body: (
          <>
            <p className="font-medium text-bad">
              A client holding this token and its port grant can open any app to the internet,
              without asking you.
            </p>
            <p>
              Use this only for p0code threads with Full access. p0server cannot see a thread’s
              access mode, so it relies on p0code to send the grant only for those threads. Never
              give the grant to an agent.
            </p>
          </>
        ),
        action: "Allow without review",
        danger: true,
      }))
    )
      return;
    await run(
      token.id,
      async () => {
        setCreated(undefined);
        const result = await api<PortGrantToken & { grant?: string }>(GRANTS, {
          id: token.id,
          trusted,
        });
        if (result.grant) setCreated({ ...result, grant: result.grant });
        reload();
      },
      trusted ? undefined : "Port requests from this token need review again",
    );
  };

  return (
    <Card title="Public port requests">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Agents can ask to open or close public TCP ports, and you review each request. You can let
          p0code skip the review for threads with Full access. MCP clients always need review.
        </p>
        {created ? (
          <div className="space-y-2 rounded-lg border border-line bg-page p-3">
            <p role="status" className="break-words">
              Port grant for {created.label || created.id}. It won’t be shown again.
            </p>
            <p>
              On the p0code host, use the OS keychain and run{" "}
              <code>p0 secrets port-grant set --account ACCOUNT_ID</code> with the account ID from{" "}
              <code>deploy_status</code>. Check the address and paste the grant at the prompt. Keep
              it out of chat.
            </p>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={created.grant} label="Copy port grant" showLabel />
              <Button onClick={() => setCreated(undefined)}>Done</Button>
            </div>
          </div>
        ) : null}
        <ErrorNote message={error} onRetry={reload} />
        {data?.map((token) => (
          <div
            key={token.id}
            className="flex items-center justify-between gap-2 border-t border-line pt-2"
          >
            <div className="min-w-0 break-words">
              {token.label || "Unnamed token"}
              <code className="block text-xs text-muted">{token.id}</code>
              <span className="text-xs text-muted">
                {token.trusted ? "Can change ports without review" : "Needs review"}
              </span>
            </div>
            <Button
              small
              disabled={!!busy}
              busy={busy === token.id}
              onClick={() => void toggle(token)}
            >
              {token.trusted ? "Require review" : "Allow without review"}
            </Button>
          </div>
        ))}
        {data && !data.length ? <p>No p0code or API tokens yet.</p> : null}
      </div>
    </Card>
  );
}
