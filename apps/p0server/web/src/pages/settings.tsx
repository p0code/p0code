import { LogOut } from "lucide-react";
import { useState } from "react";

import { api, type Provider, type Session, usePoll } from "../api";
import { ConnectSteps } from "../connect";
import { PortTrustCard } from "../ports";
import {
  Button,
  Card,
  CopyButton,
  CopyField,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  Note,
  PageHeader,
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const PATH = "/api/auth/provider";
const TOKEN_LIST_COMMAND = "sudo -u p0server p0s token list";
const SERVICE_LOGS_COMMAND = "journalctl -u p0server -n 80 --no-pager";

const toText = (list: string[] | null) => (list ?? []).join("\n");
const toList = (text: string) =>
  text
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

export function SettingsPage({ session, onSaved }: { session: Session; onSaved: () => void }) {
  usePageTitle("Settings");
  const { data, error, reload } = usePoll<Provider>(PATH, 0);
  return (
    <>
      <PageHeader title="Settings" />
      <ErrorNote message={error} onRetry={reload} />
      <div className="mb-4 grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <Card title="Connect p0code">
          <div className="p-4">
            <ConnectSteps baseDomain={session.baseDomain} />
          </div>
        </Card>
        <div className="space-y-4">
          <McpCard url={session.mcpUrl} />
          <PortTrustCard />
          <UpdateCard />
          <DiagnosticsCard />
          <AccountCard who={session.who} />
        </div>
      </div>
      <h2 className="mt-8 mb-1 text-base font-semibold">Sign-in</h2>
      <p className="mb-4 text-muted">
        One OAuth provider signs in both panel administrators and visitors of apps that require
        sign-in.
      </p>
      {data ? (
        <ProviderForm
          key={JSON.stringify(data)}
          provider={data}
          onSaved={() => {
            reload();
            onSaved();
          }}
        />
      ) : (
        <Card>
          <Loading />
        </Card>
      )}
    </>
  );
}

type McpClient = { id: string; label: string };
const clientsPath = "/api/portal/mcp-tokens";

function McpCard({ url }: { url: string }) {
  const { data, error, reload } = usePoll<McpClient[]>(clientsPath, 30000);
  const [label, setLabel] = useState("");
  const [created, setCreated] = useState<McpClient & { token: string }>();
  const { busy, run } = useAction();
  const { confirm } = useFeedback();
  if (!url) return null;
  const config = JSON.stringify(
    {
      mcpServers: {
        p0s: { type: "http", url, headers: { Authorization: "Bearer ${P0S_TOKEN}" } },
      },
    },
    null,
    2,
  );
  const revoke = async (client: McpClient) => {
    if (
      !(await confirm({
        title: "Revoke access for " + client.label + "?",
        body: "The client will be denied on its next request. Running apps stay online.",
        action: "Revoke token",
        danger: true,
      }))
    )
      return;
    await run(
      client.id,
      async () => {
        await api(clientsPath + "/revoke", { id: client.id });
        if (created?.id === client.id) setCreated(undefined);
        reload();
      },
      "Token revoked",
    );
  };
  return (
    <Card title="Connect an MCP client">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Connect directly without p0code. Each token can deploy, read logs and visitor IPs, change
          firewall rules, stop and remove apps across this server. Only give access to trusted
          clients.
        </p>
        <Field label="Streamable HTTP URL">
          <CopyField value={url} label="Copy MCP URL" />
        </Field>
        <p className="text-muted">
          Set the Authorization header to <code>Bearer &lt;token&gt;</code>. Tokens work only on
          /mcp and stay valid until revoked.
        </p>
        {created ? (
          <div className="space-y-2 rounded-lg border border-line bg-page p-3">
            <p role="status" className="break-words">
              Token for {created.label}. Save it now. It won’t be shown again.
            </p>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={created.token} label="Copy token" showLabel />
              <CopyButton text={"Bearer " + created.token} label="Copy header value" showLabel />
              <Button onClick={() => setCreated(undefined)}>Done</Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!label.trim() || busy) return;
              void run("create", async () => {
                const result = await api<McpClient & { token: string }>(clientsPath, {
                  label: label.trim(),
                });
                if (!result?.token)
                  throw new Error("No token received. Check the client list before retrying.");
                setCreated(result);
                setLabel("");
                reload();
              });
            }}
          >
            <Field label="Client name">
              <input
                className={inputClass}
                placeholder="Claude on my laptop"
                value={label}
                required
                maxLength={128}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Button
              type="submit"
              variant="primary"
              disabled={!label.trim() || !!busy}
              busy={busy === "create"}
            >
              Create MCP token
            </Button>
          </form>
        )}
        <ErrorNote message={error} onRetry={reload} />
        {data?.map((client) => (
          <div
            key={client.id}
            className="flex items-center justify-between gap-2 border-t border-line pt-2"
          >
            <div className="min-w-0 break-words">
              {client.label}
              <code className="block text-xs text-muted">{client.id}</code>
            </div>
            <Button
              small
              disabled={!!busy}
              busy={busy === client.id}
              onClick={() => void revoke(client)}
            >
              Revoke
            </Button>
          </div>
        ))}
        <details>
          <summary className="cursor-pointer">Client configuration</summary>
          <p className="my-2 text-muted">
            For clients supporting environment variable expansion, store the token as P0S_TOKEN in
            the client environment.
          </p>
          <pre className="overflow-auto rounded-lg bg-page p-2 text-xs">{config}</pre>
          <CopyButton text={config} label="Copy JSON" showLabel />
        </details>
      </div>
    </Card>
  );
}

function DiagnosticsCard() {
  return (
    <Card title="Server troubleshooting">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Useful commands to run over SSH if the panel, Caddy routes, or deployments aren't behaving
          as expected.
        </p>
        <Field label="View p0server daemon logs">
          <CopyField value={SERVICE_LOGS_COMMAND} label="Copy log command" />
        </Field>
        <Field label="List active API tokens">
          <CopyField value={TOKEN_LIST_COMMAND} label="Copy token list command" />
        </Field>
      </div>
    </Card>
  );
}

function AccountCard({ who }: { who: string }) {
  const { busy, run } = useAction();
  return (
    <Card title="Your session">
      <div className="flex flex-wrap items-center justify-between gap-3 p-4">
        <p className="min-w-0 text-muted">
          Signed in with <span className="font-medium text-ink">{who}</span>
        </p>
        <Button
          busy={busy === "logout"}
          onClick={() =>
            run("logout", async () => {
              await api("/api/portal/logout", {});
              window.dispatchEvent(new Event("signed-out"));
            })
          }
        >
          {busy === "logout" ? null : <LogOut className="size-3.5" />}
          Sign out
        </Button>
      </div>
    </Card>
  );
}

function ProviderForm({ provider, onSaved }: { provider: Provider; onSaved: () => void }) {
  const initial = {
    type: provider.type,
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: "",
    emails: toText(provider.emails),
    domains: toText(provider.domains),
    usernames: toText(provider.usernames),
    adminEmails: toText(provider.admins.emails),
    adminUsernames: toText(provider.admins.usernames),
  };
  const [form, setForm] = useState(initial);
  const { busy, failure, clearFailure, run } = useAction();
  const { confirm } = useFeedback();
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => {
    setForm({ ...form, [key]: event.target.value });
    if (failure) clearFailure();
  };
  const github = form.type === "github";
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const clientIdError =
    form.type && !form.clientId.trim() ? "Enter the OAuth client ID." : undefined;
  const issuerError =
    form.type === "oidc" && !form.issuer.trim()
      ? "Enter your OpenID Connect issuer URL."
      : undefined;
  const noAdmins =
    Boolean(form.type) &&
    toList(form.adminEmails).length === 0 &&
    (!github || toList(form.adminUsernames).length === 0);
  const noVisitors =
    Boolean(form.type) &&
    toList(form.emails).length === 0 &&
    toList(form.domains).length === 0 &&
    (!github || toList(form.usernames).length === 0);

  const list = (key: keyof typeof form, label: string, hint: string) => (
    <Field label={label} hint={hint}>
      <textarea
        rows={3}
        spellCheck={false}
        className={inputClass}
        value={form[key]}
        onChange={set(key)}
      />
    </Field>
  );

  return (
    <form
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (clientIdError || issuerError) return;
        if (provider.type && !form.type) {
          const ok = await confirm({
            title: "Turn off the sign-in provider?",
            body: "Administrators can then sign in with pair codes only, and their provider sessions end.",
            action: "Turn off",
            danger: true,
          });
          if (!ok) return;
        }
        void run(
          "save",
          async () => {
            await api(PATH, {
              type: form.type,
              issuer: form.issuer.trim(),
              clientId: form.clientId.trim(),
              clientSecret: form.clientSecret,
              emails: toList(form.emails),
              domains: toList(form.domains),
              usernames: toList(form.usernames),
              admins: {
                emails: toList(form.adminEmails),
                usernames: toList(form.adminUsernames),
              },
            });
            onSaved();
          },
          "Settings saved.",
          { silentErrorToast: true },
        );
      }}
    >
      <ErrorNote message={failure?.message} onDismiss={clearFailure} />
      <Card title="Provider">
        <div className="space-y-3 p-4">
          <Field label="Callback URL" hint="Register this as the redirect URI with your provider.">
            <CopyField value={provider.redirectUri} label="Copy callback URL" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Provider">
              <select className={inputClass} value={form.type} onChange={set("type")}>
                <option value="">None</option>
                <option value="github">GitHub</option>
                <option value="oidc">OpenID Connect (Google and others)</option>
              </select>
            </Field>
            {form.type === "oidc" ? (
              <Field label="Issuer URL" error={issuerError}>
                <input
                  type="url"
                  className={inputClass}
                  value={form.issuer}
                  aria-invalid={issuerError ? true : undefined}
                  onChange={set("issuer")}
                  placeholder="https://accounts.google.com"
                />
              </Field>
            ) : null}
            {form.type ? (
              <>
                <Field label="Client ID" error={clientIdError}>
                  <input
                    className={inputClass}
                    value={form.clientId}
                    aria-invalid={clientIdError ? true : undefined}
                    onChange={set("clientId")}
                  />
                </Field>
                <Field label="Client secret" hint="Leave blank to keep the saved secret.">
                  <input
                    type="password"
                    autoComplete="new-password"
                    className={inputClass}
                    value={form.clientSecret}
                    onChange={set("clientSecret")}
                  />
                </Field>
              </>
            ) : null}
          </div>
        </div>
      </Card>
      {form.type ? (
        <div className="grid items-start gap-3 lg:grid-cols-2">
          <Card title="Panel administrators">
            <div className="space-y-3 p-4">
              <p className="text-muted">
                These accounts get full control of the server. Pair codes keep working.
              </p>
              {noAdmins ? (
                <Note tone="warn" title="No panel administrators listed" className="mb-0">
                  Add at least one {github ? "GitHub username or " : ""}email to sign into this
                  panel with {github ? "GitHub" : "SSO"}.
                </Note>
              ) : null}
              {github ? list("adminUsernames", "GitHub usernames", "One per line.") : null}
              {list("adminEmails", "Emails", "One per line. Must be verified by the provider.")}
            </div>
          </Card>
          <Card title="App visitors">
            <div className="space-y-3 p-4">
              <p className="text-muted">
                Who may open apps that require sign-in. An empty list admits nobody.
              </p>
              {noVisitors ? (
                <Note tone="info" title="No app visitors listed yet" className="mb-0">
                  Apps with “Require sign-in” enabled will deny everyone until you list allowed
                  accounts or domains here.
                </Note>
              ) : null}
              {github ? list("usernames", "GitHub usernames", "One per line.") : null}
              {list("emails", "Emails", "One per line.")}
              {list("domains", "Email domains", "Anyone with an address at these domains.")}
            </div>
          </Card>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {dirty ? <span className="text-xs text-muted">Unsaved changes</span> : null}
        {dirty ? (
          <Button
            onClick={() => {
              setForm(initial);
              clearFailure();
            }}
          >
            Discard
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          disabled={!dirty || Boolean(clientIdError || issuerError)}
          busy={busy === "save"}
        >
          Save settings
        </Button>
      </div>
    </form>
  );
}

type ServerInfo = {
  version: string;
  canUpdate: boolean;
  update?: {
    state: "pending" | "running" | "done" | "failed";
    target?: string;
    error?: string;
    output?: string;
    at: string;
  };
};
const serverPath = "/api/portal/server";
const updating = (info: ServerInfo) =>
  info.update?.state === "pending" || info.update?.state === "running";

function UpdateCard() {
  const { data, error, reload } = usePoll<ServerInfo>(serverPath, 30000, updating);
  const { confirm } = useFeedback();
  const { run, busy, failure } = useAction();
  const [checked, setChecked] = useState<{ current: string; target: string }>();
  const [submitted, setSubmitted] = useState<ServerInfo>();
  const target = checked?.current === data?.version ? checked?.target : undefined;
  const active = (submitted !== undefined && submitted === data) || !!(data && updating(data));
  const last = data?.update;
  const check = () =>
    run("check", async () => {
      setChecked(undefined);
      const result = await api<{ version: string }>(serverPath + "/check", {});
      if (data) setChecked({ current: data.version, target: result.version });
    });
  const install = async (version: string) => {
    if (
      !(await confirm({
        title: "Update p0server to " + version + "?",
        body: "The panel will briefly disconnect while p0server restarts. Running apps stay online. Wait for any active builds to finish first.",
        action: "Install update",
      }))
    )
      return;
    await run("install", async () => {
      try {
        await api(serverPath + "/update", { version });
        setSubmitted(data);
        setChecked(undefined);
      } finally {
        reload();
      }
    });
  };
  return (
    <Card title="Server updates">
      <div className="space-y-3 p-4 break-words">
        {data ? (
          <p>
            Running <strong>{data.version}</strong> ·{" "}
            {data.version.includes("-nightly.") ? "Nightly" : "Stable"}
          </p>
        ) : !error ? (
          <Loading />
        ) : null}
        {active ? (
          <p role="status">
            {error
              ? "Reconnecting to p0server… If the panel stays offline, check journalctl -u p0server-update on the server."
              : last?.state === "running"
                ? "Installing " + last.target + "…"
                : "Update queued…"}
          </p>
        ) : (
          <ErrorNote message={error} onRetry={reload} />
        )}
        {data && !active && (
          <>
            {last?.state === "done" && last.target === data.version && (
              <p className="text-muted">
                Updated {new Date(last.at).toLocaleString()}.{" "}
                <button className="underline" onClick={() => window.location.reload()}>
                  Reload panel
                </button>
              </p>
            )}
            {last?.state === "failed" && (
              <ErrorNote message={last.error || "The last update failed."} output={last.output} />
            )}
            {!data.canUpdate ? (
              <p className="text-muted">
                Updates require the installed systemd service. Run the official installer again to
                enable updates.
              </p>
            ) : (
              <>
                {target === data.version && <p role="status">No newer release found.</p>}
                <div className="flex flex-wrap gap-2">
                  {target && target !== data.version && (
                    <Button
                      variant="primary"
                      disabled={!!busy || !!error}
                      busy={busy === "install"}
                      onClick={() => void install(target)}
                    >
                      Install {target}
                    </Button>
                  )}
                  <Button
                    disabled={!!busy || !!error}
                    busy={busy === "check"}
                    onClick={() => void check()}
                  >
                    {target ? "Check again" : "Check for updates"}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        <ErrorNote message={failure?.message} />
      </div>
    </Card>
  );
}
