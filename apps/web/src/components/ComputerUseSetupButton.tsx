import { RegistryContext } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useContext, useState } from "react";

import { refreshDesktopSnapShotState } from "../state/desktopSnapShot";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";

export function ComputerUseSetupButton({ size }: { size: "sm" | "xs" }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [busy, setBusy] = useState(false);
  const setup = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || busy) return;
    setBusy(true);
    try {
      // The existing drag helper also checks Accessibility independently of screen capture.
      await bridge.setupSnapShot("allow-accessibility");
      await refreshDesktopSnapShotState(registry, () => {});
    } catch {
      toastManager.add({ type: "error", title: gt`Could not open Accessibility settings.` });
    }
    setBusy(false);
  };
  return (
    <Button size={size} variant="outline" disabled={busy} onClick={setup}>
      <T>Set up Accessibility</T>
    </Button>
  );
}
