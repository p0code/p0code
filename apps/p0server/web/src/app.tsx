import {
  Box,
  Boxes,
  Globe,
  LayoutDashboard,
  LogOut,
  type LucideIcon,
  Server,
  Settings as SettingsIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { api, type Session } from "./api";
import { AppDetailPage } from "./pages/app-detail";
import { AppsPage } from "./pages/apps";
import { ContainersPage } from "./pages/containers";
import { LoginPage } from "./pages/login";
import { OverviewPage } from "./pages/overview";
import { SettingsPage } from "./pages/settings";
import { SitesPage } from "./pages/sites";
import { Button, cx, FeedbackProvider, useAction } from "./ui";

const NAV: { path: string; label: string; icon: LucideIcon }[] = [
  { path: "", label: "Overview", icon: LayoutDashboard },
  { path: "apps", label: "Apps", icon: Box },
  { path: "containers", label: "Containers", icon: Boxes },
  { path: "sites", label: "Sites", icon: Globe },
  { path: "settings", label: "Settings", icon: SettingsIcon },
];

const readRoute = () => window.location.hash.replace(/^#\/?/, "");

function useHashRoute() {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const update = () => setRoute(readRoute());
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}

export function App() {
  // undefined while checking, null when signed out.
  const [session, setSession] = useState<Session | null>();

  const load = useCallback(() => {
    api<Session>("/api/portal/session").then(setSession, () => setSession(null));
  }, []);

  useEffect(() => {
    load();
    const signedOut = () => setSession(null);
    window.addEventListener("signed-out", signedOut);
    return () => window.removeEventListener("signed-out", signedOut);
  }, [load]);

  return (
    <FeedbackProvider>
      {session === undefined ? null : session === null ? (
        <LoginPage onSignedIn={load} />
      ) : (
        <Shell session={session} reloadSession={load} />
      )}
    </FeedbackProvider>
  );
}

function Shell({ session, reloadSession }: { session: Session; reloadSession: () => void }) {
  const route = useHashRoute();
  const [section = "", name] = route.split("/");
  const { busy, run } = useAction();

  const signOut = () =>
    run("logout", async () => {
      await api("/api/portal/logout", {});
      window.dispatchEvent(new Event("signed-out"));
    });

  return (
    <div className="min-h-screen md:flex">
      <aside className="flex shrink-0 flex-col border-line bg-panel max-md:border-b md:sticky md:top-0 md:h-screen md:w-56 md:border-r">
        <div className="flex items-center gap-2.5 px-4 py-3.5">
          <span className="grid size-8 place-items-center rounded-lg bg-accent text-white">
            <Server className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="font-semibold">p0server</div>
            <div className="truncate text-xs text-muted">{session.baseDomain}</div>
          </div>
        </div>
        <nav className="flex gap-1 overflow-x-auto px-2 pb-2 md:flex-col">
          {NAV.map(({ path, label, icon: Icon }) => (
            <a
              key={path}
              href={`#/${path}`}
              aria-current={section === path ? "page" : undefined}
              className={cx(
                "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 font-medium whitespace-nowrap",
                section === path ? "bg-raised text-ink" : "text-muted hover:bg-raised",
              )}
            >
              <Icon className="size-4" />
              {label}
            </a>
          ))}
        </nav>
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-line px-3 py-2 max-md:hidden">
          <span className="truncate text-xs text-muted">Signed in with {session.who}</span>
          <Button variant="ghost" aria-label="Sign out" busy={busy === "logout"} onClick={signOut}>
            <LogOut className="size-4" />
          </Button>
        </div>
        <Button variant="ghost" className="absolute top-3 right-3 md:hidden" onClick={signOut}>
          Sign out
        </Button>
      </aside>
      <main className="mx-auto w-full max-w-6xl min-w-0 p-4 md:p-8">
        {section === "apps" && name ? (
          <AppDetailPage key={name} name={name} />
        ) : section === "apps" ? (
          <AppsPage session={session} />
        ) : section === "containers" ? (
          <ContainersPage />
        ) : section === "sites" ? (
          <SitesPage />
        ) : section === "settings" ? (
          <SettingsPage session={session} onSaved={reloadSession} />
        ) : (
          <OverviewPage />
        )}
      </main>
    </div>
  );
}
