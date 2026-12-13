import { KeyRound } from "lucide-react";
import { useState } from "react";

import { api, usePoll } from "../api";
import { Button, CopyField, Field, inputClass, Logo, Note, useAction, usePageTitle } from "../ui";

const PAIR_COMMAND = "sudo -u p0server p0s pair";

export function LoginPage({
  onSignedIn,
  openedConnectLink,
}: {
  onSignedIn: () => void;
  openedConnectLink: boolean;
}) {
  usePageTitle("Sign in");
  const methods = usePoll<{ oauth: "" | "github" | "oidc" }>("/api/auth/methods", 0);
  const [code, setCode] = useState("");
  const { busy, run } = useAction();
  const oauth = methods.data?.oauth;
  const signin = new URLSearchParams(window.location.search).get("signin");

  return (
    <main className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <Logo className="size-12" />
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Sign in to p0server</h1>
            <p className="mt-1 text-muted">{window.location.host}</p>
          </div>
        </div>
        {signin === "denied" || signin === "failed" ? (
          <Note title="Sign-in didn't go through">
            {signin === "failed"
              ? "The sign-in provider couldn't finish signing you in. Try again in a moment."
              : "Either that account isn't a panel administrator, or the sign-in provider stopped it. An administrator can add the account under Settings → Panel administrators."}{" "}
            Meanwhile, sign in with a pair code: run{" "}
            <code className="font-mono text-xs text-ink">{PAIR_COMMAND}</code> on the server.
          </Note>
        ) : null}
        {openedConnectLink ? (
          <Note tone="info" title="That link is for p0code">
            It holds an API token. Paste it in p0code under Settings → Deploy → Add → Your server.
          </Note>
        ) : null}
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
                await api("/api/auth/login", { code: code.trim() });
                window.history.replaceState(null, "", "/");
                onSignedIn();
              });
            }}
          >
            <Field label="Pair code">
              <input
                className={`${inputClass} h-10 text-center font-mono text-base tracking-widest uppercase`}
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase())}
                placeholder="XXXX-XXXX-XXXX"
                autoComplete="one-time-code"
                autoCapitalize="characters"
                spellCheck={false}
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
          <div className="mt-4 border-t border-line pt-4 text-xs text-muted">
            <p className="mb-2">
              Get a code by running this on the server. It works once, for 10 minutes.
            </p>
            <CopyField value={PAIR_COMMAND} label="Copy command" />
          </div>
        </div>
      </div>
    </main>
  );
}
