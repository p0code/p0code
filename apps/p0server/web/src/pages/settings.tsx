import { LogOut } from "lucide-react";
import { useState } from "react";

import { api, type Provider, type Session, usePoll } from "../api";
import { ConnectSteps } from "../connect";
import {
  Button,
  Card,
  CopyField,
  ErrorNote,
  Field,
  inputClass,
  Loading,
  PageHeader,
  useAction,
  useFeedback,
  usePageTitle,
} from "../ui";

const PATH = "/api/auth/provider";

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
      <ErrorNote message={error} />
      <div className="mb-4 grid items-start gap-4 lg:grid-cols-2">
        <Card title="Connect p0code">
          <div className="p-4">
            <ConnectSteps />
          </div>
        </Card>
        <div className="space-y-4">
          <McpCard url={session.mcpUrl} />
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

function McpCard({ url }: { url: string }) {
  if (!url) return null;
  return (
    <Card title="MCP">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Any MCP client can deploy, inspect, read logs and control the same apps as this panel.
          Authenticate with a token from{" "}
          <code className="font-mono text-xs">sudo -u p0server p0s token create</code>.
        </p>
        <Field label="Streamable HTTP URL">
          <CopyField value={url} label="Copy MCP URL" />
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
  const [form, setForm] = useState({
    type: provider.type,
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: "",
    emails: toText(provider.emails),
    domains: toText(provider.domains),
    usernames: toText(provider.usernames),
    adminEmails: toText(provider.admins.emails),
    adminUsernames: toText(provider.admins.usernames),
  });
  const { busy, run } = useAction();
  const { confirm } = useFeedback();
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) =>
    setForm({ ...form, [key]: event.target.value });
  const github = form.type === "github";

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
              issuer: form.issuer,
              clientId: form.clientId,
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
        );
      }}
    >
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
              <Field label="Issuer URL">
                <input
                  type="url"
                  className={inputClass}
                  value={form.issuer}
                  onChange={set("issuer")}
                  placeholder="https://accounts.google.com"
                />
              </Field>
            ) : null}
            {form.type ? (
              <>
                <Field label="Client ID">
                  <input className={inputClass} value={form.clientId} onChange={set("clientId")} />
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
              {github ? list("adminUsernames", "GitHub usernames", "One per line.") : null}
              {list("adminEmails", "Emails", "One per line. Must be verified by the provider.")}
            </div>
          </Card>
          <Card title="App visitors">
            <div className="space-y-3 p-4">
              <p className="text-muted">
                Who may open apps that require sign-in. An empty list admits nobody.
              </p>
              {github ? list("usernames", "GitHub usernames", "One per line.") : null}
              {list("emails", "Emails", "One per line.")}
              {list("domains", "Email domains", "Anyone with an address at these domains.")}
            </div>
          </Card>
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button type="submit" variant="primary" busy={busy === "save"}>
          Save settings
        </Button>
      </div>
    </form>
  );
}
