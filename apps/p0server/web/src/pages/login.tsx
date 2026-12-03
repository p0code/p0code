import { KeyRound, Server } from "lucide-react";
import { useState } from "react";

import { api, usePoll } from "../api";
import { Button, ErrorNote, Field, inputClass, useAction } from "../ui";

export function LoginPage({ onSignedIn }: { onSignedIn: () => void }) {
  const methods = usePoll<{ oauth: "" | "github" | "oidc" }>("/api/auth/methods", 0);
  const [code, setCode] = useState("");
  const { busy, run } = useAction();
  const oauth = methods.data?.oauth;
  const denied = new URLSearchParams(window.location.search).get("signin") === "denied";

  return (
    <main className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3">
          <span className="grid size-12 place-items-center rounded-xl bg-accent text-white">
            <Server className="size-6" />
          </span>
          <h1 className="text-xl font-semibold">Sign in to p0server</h1>
        </div>
        <ErrorNote
          message={denied ? "That account is not an administrator of this server." : undefined}
        />
        <div className="rounded-xl border border-line bg-panel p-5">
          {oauth ? (
            <>
              <Button
                variant="primary"
                className="h-10 w-full"
                onClick={() => window.location.assign("/auth/admin")}
              >
                <KeyRound className="size-4" />
                Continue with {oauth === "github" ? "GitHub" : "single sign-on"}
              </Button>
              <div className="my-4 flex items-center gap-3 text-xs text-muted">
                <span className="h-px flex-1 bg-line" />
                or use a pair code
                <span className="h-px flex-1 bg-line" />
              </div>
            </>
          ) : null}
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run("login", async () => {
                await api("/api/auth/login", { code });
                window.history.replaceState(null, "", "/");
                onSignedIn();
              });
            }}
          >
            <Field
              label="Pair code"
              hint={
                <>
                  Run <code className="font-mono">sudo -u p0server p0s pair</code> on the server.
                </>
              }
            >
              <input
                className={`${inputClass} text-center font-mono tracking-widest uppercase`}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder="XXXX-XXXX-XXXX"
                autoComplete="one-time-code"
                required
              />
            </Field>
            <Button
              type="submit"
              variant={oauth ? "secondary" : "primary"}
              className="h-10 w-full"
              busy={busy === "login"}
            >
              Sign in
            </Button>
          </form>
        </div>
      </div>
    </main>
  );
}
