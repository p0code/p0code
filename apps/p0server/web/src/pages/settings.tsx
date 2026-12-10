import { Copy } from "lucide-react";
import { useState } from "react";

import { api, type Provider, type Session, usePoll } from "../api";
import {
  Button,
  Card,
  Empty,
  ErrorNote,
  Field,
  inputClass,
  PageHeader,
  useAction,
  useFeedback,
} from "../ui";

const PATH = "/api/auth/provider";

const toText = (list: string[] | null) => (list ?? []).join("\n");
const toList = (text: string) =>
  text
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

export function SettingsPage({ session, onSaved }: { session: Session; onSaved: () => void }) {
  const { data, error, reload } = usePoll<Provider>(PATH, 0);
  return (
    <>
      <PageHeader
        title="Settings"
        subtitle="One OAuth provider signs in both administrators and app visitors."
      />
      <ErrorNote message={error} />
      <McpCard url={session.mcpUrl} />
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
          <Empty>Loading…</Empty>
        </Card>
      )}
    </>
  );
}

function McpCard({ url }: { url: string }) {
  const { notify } = useFeedback();
  if (!url) return null;
  return (
    <Card title="MCP">
      <div className="space-y-3 p-4">
        <p className="text-muted">
          Point any MCP client at this URL with a deploy token as its bearer token. The tools list,
          deploy, inspect, read logs and control the same apps as this panel.
        </p>
        <Field label="Streamable HTTP URL" hint="Authenticate with a token from p0s token create.">
          <div className="flex gap-2">
            <input readOnly className={`${inputClass} font-mono text-xs`} value={url} />
            <Button
              aria-label="Copy MCP URL"
              onClick={() =>
                navigator.clipboard.writeText(url).then(
                  () => notify("Copied."),
                  () => notify("Could not copy.", "bad"),
                )
              }
            >
              <Copy className="size-3.5" />
            </Button>
          </div>
        </Field>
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
  const { notify } = useFeedback();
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
      onSubmit={(event) => {
        event.preventDefault();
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
            <div className="flex gap-2">
              <input
                readOnly
                className={`${inputClass} font-mono text-xs`}
                value={provider.redirectUri}
              />
              <Button
                aria-label="Copy callback URL"
                onClick={() =>
                  navigator.clipboard.writeText(provider.redirectUri).then(
                    () => notify("Copied."),
                    () => notify("Could not copy.", "bad"),
                  )
                }
              >
                <Copy className="size-3.5" />
              </Button>
            </div>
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
