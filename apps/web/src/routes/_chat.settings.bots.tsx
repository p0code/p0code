import { createFileRoute, Navigate } from "@tanstack/react-router";

import { BotsSettingsPanel } from "../components/settings/BotsSettingsPanel";
import { useClientSettings, useClientSettingsHydrationStatus } from "../hooks/useSettings";

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotsSettingsRoute,
});

function BotsSettingsRoute() {
  const enabled = useClientSettings((settings) => settings.botsEnabled);
  const hydration = useClientSettingsHydrationStatus();
  if (enabled) return <BotsSettingsPanel />;
  // The switch reads as off until saved settings load, so a link must not redirect before then.
  if (hydration === "pending" || hydration === "retrying") return null;
  return <Navigate to="/settings/labs" hash="bots" replace />;
}
