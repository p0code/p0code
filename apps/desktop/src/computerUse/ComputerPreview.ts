// @effect-diagnostics globalTimers:off -- The preview loop spans independent IPC calls outside Effect fibers.
import type { DesktopComputerUsePreview } from "@t3tools/contracts";
import type { Element } from "@crowecawcaw/xa11y";
import type { Rect } from "./AgentCursor.ts";
import { sensitive } from "./ComputerUse.ts";

export type PreviewNode = Pick<
  Element,
  "pid" | "name" | "role" | "value" | "editable" | "visible" | "minimized" | "stableId" | "raw"
> & { readonly bounds: Rect | null; children(): Promise<PreviewNode[]> };

export interface PreviewTarget {
  readonly name: string;
  readonly pid: number | null;
  windows(): Promise<PreviewNode[]>;
}

export interface WindowCapture {
  /** The newest frame as a small JPEG data URL, or null when the window has none. */
  frame(): Promise<string | null>;
  close(): void;
}

export interface PreviewHost {
  /** False without an OS permission the user already gave. Must never prompt. */
  permitted(): boolean;
  /** The id of the only on-screen window this process has at these bounds. */
  findWindow(pid: number, bounds: Rect): Promise<number | undefined>;
  capture(windowId: number): WindowCapture;
  readonly windows: boolean;
}

const INTERVAL_MS = 2_000;
// A changed window needs one capture interval to reach the stream after it was scanned.
const SETTLE_MS = 300;
const FRAME_TIMEOUT_MS = 3_000;
// An unresponsive app must not leave its last frame on show.
const STALE_MS = 5_000;
const SCAN_LIMIT = 2_000;
const SCAN_TIMEOUT_MS = 2_000;

const PRIVATE_APP =
  /1password|bitwarden|lastpass|dashlane|keepass|keychain|^passwords$|proton ?pass|authenticator/i;
const PRIVATE_WINDOW = /incognito|inprivate|private (?:browsing|window)/i;
const OWN_APP = /p0 ?code|t3 ?code/i;
const MASKED_VALUE = /^[•●*∙]+$/u;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Inspection =
  | { readonly status: "clear"; readonly pid: number; readonly bounds: Rect; readonly key: string }
  | { readonly status: "private" | "unavailable" };

function isPrivate(node: PreviewNode, windows: boolean): boolean {
  const label = `${node.role} ${node.name ?? ""}`;
  if (sensitive(label) || PRIVATE_WINDOW.test(label)) return true;
  if (JSON.stringify(node.raw ?? null).includes("AXSecureTextField")) return true;
  if (!node.editable) return false;
  if (node.value && MASKED_VALUE.test(node.value.trim())) return true;
  // UI Automation's password flag is not exposed here, so an unlabeled or unreadable field may be one.
  return windows && (!node.name?.trim() || node.value === null);
}

/** Anything that cannot be fully read counts as unavailable, never as safe. */
async function inspect(target: PreviewTarget, windows: boolean): Promise<Inspection> {
  const { pid } = target;
  const open = await target.windows();
  const window = open[0];
  if (!pid || pid === process.pid || !window || open.length !== 1) return { status: "unavailable" };
  const { bounds } = window;
  if (window.pid !== pid || !window.visible || window.minimized === true || !bounds)
    return { status: "unavailable" };
  const title = window.name ?? "";
  if (OWN_APP.test(target.name) || OWN_APP.test(title)) return { status: "unavailable" };
  if (PRIVATE_APP.test(target.name)) return { status: "private" };

  const deadline = performance.now() + SCAN_TIMEOUT_MS;
  const queue = [window];
  for (let index = 0; index < queue.length; index++) {
    if (index >= SCAN_LIMIT || performance.now() > deadline) return { status: "unavailable" };
    const node = queue[index]!;
    if (isPrivate(node, windows)) return { status: "private" };
    queue.push(...(await node.children()));
  }
  return {
    status: "clear",
    pid,
    bounds,
    key: JSON.stringify([title, window.stableId, bounds.x, bounds.y, bounds.width, bounds.height]),
  };
}

/**
 * Samples the approved app's only window for a local thumbnail. Each frame is sent only when the
 * window was identified and free of private content both before and after it was taken.
 */
export function runComputerPreview(
  target: PreviewTarget,
  host: PreviewHost,
  shown: () => boolean,
  emit: (preview: DesktopComputerUsePreview) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open:
    | { readonly key: string; readonly id: number; readonly capture: WindowCapture }
    | undefined;

  const release = () => {
    open?.capture.close();
    open = undefined;
  };

  async function sample(): Promise<DesktopComputerUsePreview> {
    if (!shown() || !host.permitted()) return { status: "unavailable" };
    const before = await inspect(target, host.windows);
    if (before.status !== "clear") return { status: before.status };
    if (open?.key !== before.key) {
      const id = await host.findWindow(before.pid, before.bounds);
      if (stopped || id === undefined) return { status: "unavailable" };
      if (open?.id !== id) release();
      open = { id, key: before.key, capture: open?.capture ?? host.capture(id) };
    }
    const { capture } = open;
    await delay(SETTLE_MS);
    if (stopped) return { status: "unavailable" };
    const image = await Promise.race([capture.frame(), delay(FRAME_TIMEOUT_MS).then(() => null)]);
    if (stopped || image === null) return { status: "unavailable" };
    const after = await inspect(target, host.windows);
    if (after.status !== "clear") return { status: after.status };
    if (after.key !== before.key || !shown() || !host.permitted()) return { status: "unavailable" };
    return { status: "live", image };
  }

  async function tick() {
    const started = performance.now();
    const stale = setTimeout(() => {
      if (!stopped) emit({ status: "unavailable" });
    }, STALE_MS);
    const preview = await sample().catch(() => ({ status: "unavailable" }) as const);
    clearTimeout(stale);
    if (stopped) return;
    if (preview.status !== "live") release();
    emit(preview);
    // Reading a large window is work for its app too, so slow scans run less often.
    timer = setTimeout(tick, Math.max(INTERVAL_MS, (performance.now() - started) * 4));
  }
  void tick();

  return () => {
    stopped = true;
    clearTimeout(timer);
    release();
  };
}
