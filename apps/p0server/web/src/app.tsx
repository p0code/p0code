import {
  Box,
  Boxes,
  Database,
  Globe,
  LayoutDashboard,
  LogOut,
  type LucideIcon,
  Settings as SettingsIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { api, type Session } from "./api";
import { AppDetailPage } from "./pages/app-detail";
import { AppsPage } from "./pages/apps";
import { ContainersPage } from "./pages/containers";
import { DatabaseDetailPage, DatabasesPage } from "./pages/databases";
import { LoginPage } from "./pages/login";
import { OverviewPage } from "./pages/overview";
import { SettingsPage } from "./pages/settings";
import { SitesPage } from "./pages/sites";
import { PendingPorts } from "./ports";
import { Button, cx, FeedbackProvider, Loading, Logo, Note, useAction } from "./ui";

const NAV: { path: string; label: string; icon: LucideIcon }[] = [
  { path: "", label: "Overview", icon: LayoutDashboard },
  { path: "apps", label: "Apps", icon: Box },
  { path: "databases", label: "Databases", icon: Database },
  { path: "containers", label: "Containers", icon: Boxes },
  { path: "sites", label: "Sites", icon: Globe },
  { path: "settings", label: "Settings", icon: SettingsIcon },
];

const isConnectLink = () => /^#(?:token|pair)=/.test(window.location.hash);
const readRoute = () => (isConnectLink() ? "" : window.location.hash.replace(/^#\/?/, ""));

function useHashRoute() {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const update = () => {
      setRoute(readRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}

/** Remove deploy credentials from the address bar and history if opened in a browser. */
function takeConnectLink(): boolean {
  if (!isConnectLink()) return false;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

export function App() {
  // undefined while checking, null when signed out.
  const [session, setSession] = useState<Session | null>();
  const [openedConnectLink, setOpenedConnectLink] = useState(takeConnectLink);

  const load = useCallback(() => {
    api<Session>("/api/portal/session").then(setSession, () => setSession(null));
  }, []);

  useEffect(() => {
    load();
    const signedOut = () => setSession(null);
    // The link can also be pasted into a tab that already has the panel open.
    const connectLink = () => {
      if (takeConnectLink()) setOpenedConnectLink(true);
    };
    window.addEventListener("signed-out", signedOut);
    window.addEventListener("hashchange", connectLink);
    return () => {
      window.removeEventListener("signed-out", signedOut);
      window.removeEventListener("hashchange", connectLink);
    };
  }, [load]);

  return (
    <FeedbackProvider>
      {session === undefined ? (
        <main className="grid min-h-screen place-items-center p-4">
          <Loading>Checking session…</Loading>
        </main>
      ) : session === null ? (
        <LoginPage onSignedIn={load} openedConnectLink={openedConnectLink} />
      ) : (
        <Shell
          session={session}
          reloadSession={load}
          connectNote={openedConnectLink}
          onDismissConnectNote={() => setOpenedConnectLink(false)}
        />
      )}
    </FeedbackProvider>
  );
}

function Shell({
  session,
  reloadSession,
  connectNote,
  onDismissConnectNote,
}: {
  session: Session;
  reloadSession: () => void;
  connectNote: boolean;
  onDismissConnectNote: () => void;
}) {
  const route = useHashRoute();
  const [section = "", rawName, tab] = route.split("/");
  const name = rawName ? decodeURIComponent(rawName) : undefined;
  const { busy, run } = useAction();

  const signOut = () =>
    run("logout", async () => {
      await api("/api/portal/logout", {});
      window.dispatchEvent(new Event("signed-out"));
    });

  return (
    <div className="min-h-screen md:flex">
      <aside className="z-20 flex shrink-0 flex-col border-line bg-panel max-md:sticky max-md:top-0 max-md:border-b md:sticky md:top-0 md:h-screen md:w-56 md:border-r">
        <div className="flex items-center gap-2.5 px-4 py-3 md:py-3.5">
          <Logo className="size-8" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">p0server</div>
            <div className="truncate text-xs text-muted">
              {session.baseDomain || "No domain set"}
            </div>
          </div>
          <Button
            variant="ghost"
            square
            className="md:hidden"
            aria-label="Sign out"
            busy={busy === "logout"}
            onClick={signOut}
          >
            {busy === "logout" ? null : <LogOut className="size-4" />}
          </Button>
        </div>
        <nav
          aria-label="Sections"
          className="grid grid-cols-6 max-[400px]:grid-cols-3 px-1 pb-1.5 md:flex md:flex-col md:gap-1 md:px-2 md:pb-2"
        >
          {NAV.map(({ path, label, icon: Icon }) => (
            <a
              key={path}
              href={`#/${path}`}
              aria-current={section === path ? "page" : undefined}
              className={cx(
                "flex items-center rounded-lg font-medium whitespace-nowrap max-md:flex-col max-md:gap-0.5 max-md:py-1.5 max-md:text-[11px] md:gap-2.5 md:px-2.5 md:py-1.5",
                section === path
                  ? "bg-raised text-ink"
                  : "text-muted hover:bg-raised hover:text-ink",
              )}
            >
              <Icon className="size-4" />
              {label}
            </a>
          ))}
        </nav>
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-line py-2 pr-2 pl-4 max-md:hidden">
          <span className="min-w-0 text-xs text-muted">
            Signed in with
            <span className="block truncate text-ink">{session.who}</span>
          </span>
          <Button
            variant="ghost"
            square
            aria-label="Sign out"
            busy={busy === "logout"}
            onClick={signOut}
          >
            {busy === "logout" ? null : <LogOut className="size-4" />}
          </Button>
        </div>
      </aside>
      <main className="mx-auto w-full max-w-6xl min-w-0 px-4 py-5 md:p-8">
        {connectNote ? (
          <Note
            tone="info"
            title="Open this link in p0code"
            action={
              <Button variant="ghost" onClick={onDismissConnectNote}>
                Got it
              </Button>
            }
          >
            Keep the link private. Paste it in p0code under{" "}
            <b className="font-medium text-ink">Settings → Deploy → Add → Your server (p0server)</b>
            . We removed the link from the address bar. You can create a new pairing link in this
            panel’s Settings.
          </Note>
        ) : null}
        {tab === "ports" ? null : <PendingPorts />}
        {section === "apps" && name ? (
          <AppDetailPage key={name} name={name} tab={tab} session={session} />
        ) : section === "apps" ? (
          <AppsPage session={session} />
        ) : section === "databases" && name ? (
          <DatabaseDetailPage key={name} name={name} />
        ) : section === "databases" ? (
          <DatabasesPage />
        ) : section === "containers" ? (
          <ContainersPage />
        ) : section === "sites" ? (
          <SitesPage />
        ) : section === "settings" ? (
          <SettingsPage session={session} onSaved={reloadSession} />
        ) : (
          <OverviewPage session={session} />
        )}
      </main>
    </div>
  );
}
