import { ExternalLink, Lock, Plus } from "lucide-react";
import { useState } from "react";

import { api, APPS, type AppList, type Session, usePoll } from "../api";
import { ago, parseEnv } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorNote,
  Field,
  inputClass,
  Modal,
  PageHeader,
  Status,
  stateTone,
  Table,
  useAction,
} from "../ui";

export function AppsPage({ session }: { session: Session }) {
  const { data, error, reload } = usePoll<AppList>(APPS);
  const [deploying, setDeploying] = useState(false);

  return (
    <>
      <PageHeader title="Apps" subtitle="Containers deployed and routed by p0server.">
        <Button variant="primary" onClick={() => setDeploying(true)}>
          <Plus className="size-4" />
          Deploy app
        </Button>
      </PageHeader>
      <ErrorNote message={error ?? data?.engine.message ?? undefined} />
      <Card>
        {data?.apps.length ? (
          <Table head={["Name", "Status", "Address", "Image", "Deployed"]}>
            {data.apps.map((app) => (
              <tr key={app.name} className="hover:bg-raised">
                <td>
                  <a href={`#/apps/${app.name}`} className="font-medium hover:underline">
                    {app.name}
                  </a>
                </td>
                <td>
                  <Status tone={stateTone(app.state, app.health)}>
                    {app.health === "unhealthy" ? "unhealthy" : app.state}
                  </Status>
                </td>
                <td className="whitespace-nowrap">
                  <span className="inline-flex items-center gap-2">
                    {app.url ? (
                      <a
                        href={app.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-accent hover:underline"
                      >
                        {app.url.replace(/^https?:\/\//, "")}
                        <ExternalLink className="size-3" />
                      </a>
                    ) : null}
                    {app.requireSignIn ? (
                      <Badge>
                        <Lock className="mr-1 inline size-3" />
                        Sign-in
                      </Badge>
                    ) : null}
                  </span>
                </td>
                <td className="max-w-56 truncate font-mono text-xs">{app.image}</td>
                <td className="whitespace-nowrap text-muted">{ago(app.deployedAt)}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>{data ? "No apps yet. Deploy an image to get started." : "Loading…"}</Empty>
        )}
      </Card>
      {deploying ? (
        <DeployDialog
          session={session}
          onClose={() => setDeploying(false)}
          onDone={() => {
            setDeploying(false);
            reload();
          }}
        />
      ) : null}
    </>
  );
}

function DeployDialog({
  session,
  onClose,
  onDone,
}: {
  session: Session;
  onClose: () => void;
  onDone: () => void;
}) {
  const { busy, run } = useAction();

  return (
    <Modal title="Deploy app" onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const text = (key: string) => String(form.get(key) ?? "").trim();
          void run(
            "deploy",
            async () => {
              const env = String(form.get("env") ?? "");
              await api(APPS, {
                name: text("name"),
                source: { _tag: "image", image: text("image") },
                ...(text("port") ? { port: Number(text("port")) } : {}),
                ...(text("subdomain") ? { subdomain: text("subdomain") } : {}),
                ...(env.trim() ? { env: parseEnv(env) } : {}),
                ...(form.has("requireSignIn") ? { requireSignIn: true } : {}),
              });
              onDone();
            },
            "Deployed.",
          );
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">
            <input
              name="name"
              className={inputClass}
              required
              maxLength={48}
              pattern="[a-z0-9][a-z0-9\-]*"
              placeholder="my-app"
            />
          </Field>
          <Field label="Image">
            <input name="image" className={inputClass} required placeholder="traefik/whoami" />
          </Field>
          <Field label="Subdomain" hint={`.${session.baseDomain}`}>
            <input name="subdomain" className={inputClass} placeholder="Same as the name" />
          </Field>
          <Field label="Container port">
            <input
              name="port"
              type="number"
              min={1}
              max={65535}
              className={inputClass}
              placeholder="From the image"
            />
          </Field>
        </div>
        <Field label="Environment variables" hint="One KEY=value per line.">
          <textarea name="env" rows={4} spellCheck={false} className={`${inputClass} font-mono`} />
        </Field>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="requireSignIn" disabled={!session.signInReady} />
          Require sign-in
          {session.signInReady ? null : (
            <span className="text-xs text-muted">Set up a provider in Settings first.</span>
          )}
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy === "deploy"}>
            Deploy
          </Button>
        </div>
      </form>
    </Modal>
  );
}
