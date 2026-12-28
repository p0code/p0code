// The relay portal opens a machine's app with this marker. It only picks the first page shown:
// machines and the portal's address come from the environment's own relay status.
const MARKER = "relayWorkspace";
const PENDING_KEY = "t3code:relay-workspace-entry";

export function hasRelayWorkspaceMarker(searchStr: string): boolean {
  return new URLSearchParams(searchStr).get(MARKER) === "1";
}

/** Keeps the marker through pairing, which reloads the app at "/". */
export function rememberRelayWorkspaceEntry(searchStr: string) {
  if (!hasRelayWorkspaceMarker(searchStr)) return;
  try {
    sessionStorage.setItem(PENDING_KEY, "1");
  } catch {}
}

export function pendingRelayWorkspaceEntry(): boolean {
  try {
    return sessionStorage.getItem(PENDING_KEY) === "1";
  } catch {
    return false;
  }
}

/** Whether this load came from the relay portal. True once per entry. */
export function takeRelayWorkspaceEntry(searchStr: string): boolean {
  const pending = pendingRelayWorkspaceEntry();
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch {}
  return pending || hasRelayWorkspaceMarker(searchStr);
}
