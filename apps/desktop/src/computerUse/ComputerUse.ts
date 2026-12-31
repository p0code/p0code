// @effect-diagnostics globalTimers:off -- Desktop idle timeout spans independent IPC calls outside Effect fibers.
import type { ComputerUseRequest, ComputerUseReply } from "@t3tools/contracts";
import type { Element } from "@crowecawcaw/xa11y";
import type { AgentCursor, Rect } from "./AgentCursor.ts";
import type { PreviewTarget } from "./ComputerPreview.ts";
import type { AccessibilityDenial } from "../permissions/MacAccessibility.ts";

type Control = Pick<
  Element,
  | "pid"
  | "name"
  | "role"
  | "enabled"
  | "visible"
  | "editable"
  | "press"
  | "scrollIntoView"
  | "setValue"
> & { readonly bounds?: Rect | null; children(): Promise<Control[]> };
type Target = {
  name: string;
  pid: number | null;
  children(): Promise<Control[]>;
  windows?: PreviewTarget["windows"];
};
type Bar = { show: (action: string) => Promise<void>; close: () => void };
interface Host {
  accessibilityGranted(): boolean;
  /** Diagnostic only. The running app must report its own grant. */
  explainAccessibilityDenial(): Promise<AccessibilityDenial>;
  setupNeeded?(threadId: string): void;
  find(name: string): Promise<Target | undefined>;
  confirm(title: string, detail: string, signal: AbortSignal): Promise<boolean>;
  bar(title: string, stop: () => void, threadId: string): Bar;
  cursor(name: string): AgentCursor;
  /** Offers the approved app for a local preview until the returned function runs. */
  preview?(app: Target, threadId: string): () => void;
}
type Grant = {
  owner: string;
  threadId: string;
  app: Target;
  bar: Bar;
  cursor: AgentCursor;
  endPreview: (() => void) | undefined;
  refs: Map<string, { control: Control; label: string }>;
};
const clean = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 128);
function labelFor(control: Control) {
  return clean(control.role + " " + (control.name ?? ""));
}
export function sensitive(label: string) {
  return /password|passcode|secure.?text|secret|token|private.?key|api.?key|one.?time.?code/i.test(
    label,
  );
}
/** Reading bounds is a native call; a control without readable bounds just gets no pointer. */
function boundsOf(control: Control): Rect | null {
  try {
    return control.bounds ?? null;
  } catch {
    return null;
  }
}
/** The cursor is decoration only: it must never block, delay forever or fail an approved action. */
async function show(animation: () => Promise<void>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      animation(),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, 1500);
      }),
    ]);
  } catch {
  } finally {
    clearTimeout(timeout);
  }
}
class Refused {
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

const SETUP_ACCESSIBILITY =
  "Ask the user to click Set up Accessibility in p0code Settings → Labs → Devices → Computer use on this Mac, then enable p0code in System Settings → Privacy & Security → Accessibility. Wait for the user before starting a new session.";
const DENIAL_MESSAGES: Record<AccessibilityDenial, string> = {
  denied: SETUP_ACCESSIBILITY,
  stale:
    "A fresh Accessibility check succeeded, but the running p0code app still reports no access. Ask the user to quit and reopen p0code. Wait for the user before starting a new session.",
  unverified:
    SETUP_ACCESSIBILITY + " If p0code is already on there, ask the user to quit and reopen p0code.",
};

function failureMessage(error: unknown) {
  if (error instanceof Refused) return error.message;
  // xa11y loads on demand, so match its permission errors by name.
  if (
    error instanceof Error &&
    (error.name === "PermissionDeniedError" || error.name === "AccessibilityNotEnabledError")
  )
    return "Computer use failed. Check accessibility permissions and the target app.";
  return "Computer use failed. The target app may have closed or stopped responding. Check it before starting a new session.";
}

export function makeComputerUse(host: Host) {
  async function recheckStart(signal: AbortSignal, threadId: string) {
    const denial = await host.explainAccessibilityDenial();
    signal.throwIfAborted();
    // The permission-change notification can arrive while the probe is running.
    if (host.accessibilityGranted()) return;
    if (denial !== "stale") host.setupNeeded?.(threadId);
    throw new Refused(DENIAL_MESSAGES[denial]);
  }
  function requireAccessibility() {
    // Revocation ends an active session immediately, without waiting for a helper.
    if (!host.accessibilityGranted()) throw new Refused(SETUP_ACCESSIBILITY);
  }
  let grant: Grant | undefined;
  let pending:
    | {
        requestId: string;
        owner: string;
        threadId: string;
        abort: AbortController;
        authorize?: () => void;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let serial = 0;
  const stopListeners = new Set<() => void>();
  function stop() {
    clearTimeout(timer);
    pending?.abort.abort();
    const old = grant;
    grant = undefined;
    old?.endPreview?.();
    old?.refs.clear();
    old?.bar.close();
    old?.cursor.close();
    if (old) for (const listener of stopListeners) listener();
  }
  function renew() {
    clearTimeout(timer);
    timer = setTimeout(stop, 90_000);
  }
  async function snapshot(active: Grant, signal: AbortSignal) {
    active.refs.clear();
    const lines: string[] = [];
    const queue = (await active.app.children()).map((control) => ({ control, depth: 0 }));
    for (let i = 0; i < queue.length && i < 240; i++) {
      signal.throwIfAborted();
      const entry = queue[i];
      if (!entry) break;
      const { control, depth } = entry;
      if (control.pid !== active.app.pid) continue;
      const label = labelFor(control);
      if (sensitive(label)) continue;
      if (control.visible) {
        const ref = "c" + ++serial;
        active.refs.set(ref, { control, label });
        lines.push(
          ref +
            " " +
            JSON.stringify(label) +
            (control.enabled ? "" : " (disabled)") +
            (control.editable ? " (editable)" : ""),
        );
      }
      if (depth < 12 && queue.length < 240) {
        const children = await control.children();
        for (const child of children.slice(0, 240 - queue.length))
          queue.push({ control: child, depth: depth + 1 });
      }
    }
    signal.throwIfAborted();
    if (!lines.length)
      throw new Refused(
        "No accessible controls. Check OS accessibility permissions and the app window.",
      );
    return lines.join("\n");
  }
  async function execute(
    request: ComputerUseRequest,
    owner: string,
    signal: AbortSignal,
    ready: (requestId: string) => void,
  ) {
    const { input, provider, threadId } = request;
    if (input.action === "start") {
      if (grant) throw new Refused("Stop the current session before starting another.");
      if (!input.app) throw new Refused("Specify the exact name of a running app.");
      if (!host.accessibilityGranted()) await recheckStart(signal, threadId);
      signal.throwIfAborted();
      const app = await host.find(input.app);
      signal.throwIfAborted();
      if (!app || !app.pid || app.pid === process.pid || app.name !== input.app)
        throw new Refused("Choose a unique running app other than p0code.");
      const title = clean(provider) + " · " + clean(app.name);
      const allowed = await host.confirm(
        "Allow computer use in " + clean(app.name) + "?",
        clean(provider) +
          (threadId === "external-mcp" ? "" : " · Thread " + clean(threadId)) +
          "\n\nControl labels and visible text from this app’s windows will be shared with the agent. A preview of the controlled window may appear in your sidebar. The preview stays on this computer. Each interaction requires approval. Access expires after 90 seconds idle.",
        signal,
      );
      signal.throwIfAborted();
      if (!allowed) throw new Refused("Computer use declined. Do not retry.");
      const bar = host.bar(title, stop, threadId);
      grant = {
        owner,
        threadId,
        app,
        bar,
        cursor: host.cursor(clean(provider)),
        endPreview: host.preview?.(app, threadId),
        refs: new Map(),
      };
    } else requireAccessibility();
    const active = grant;
    if (!active || owner !== active.owner)
      throw new Refused("No approved session for this caller.");
    if (input.action === "start" || input.action === "snapshot") {
      if (threadId === "external-mcp" && input.action === "snapshot") {
        const approved = await host.confirm(
          "Share another snapshot of " + clean(active.app.name) + "?",
          clean(provider),
          signal,
        );
        signal.throwIfAborted();
        if (!approved) throw new Refused("Snapshot declined. Do not retry.");
      }
      await active.bar.show("Reading controls");
      signal.throwIfAborted();
      requireAccessibility();
      return snapshot(active, signal);
    }
    const target = active.refs.get(input.ref ?? "");
    if (!target)
      throw new Refused("Unknown control. Start a new session and use a ref from its snapshot.");
    const { control, label } = target;
    const text = input.text;
    if (input.action === "fill" && (text === undefined || !control.editable))
      throw new Refused("Fill needs an editable control and text.");
    const action =
      input.action === "press" ? "Press" : input.action === "fill" ? "Fill" : "Scroll to";
    await active.bar.show("Awaiting approval · " + action);
    signal.throwIfAborted();
    await show(() => active.cursor.point(boundsOf(control), "Awaiting approval"));
    signal.throwIfAborted();
    const allowed = await host.confirm(
      action + " in " + clean(active.app.name) + "?",
      label + (input.action === "fill" ? "\n\nReplacement text\n" + JSON.stringify(text) : ""),
      signal,
    );
    signal.throwIfAborted();
    if (!allowed) throw new Refused("Action declined. Do not retry.");
    await active.bar.show(action + " · " + clean(control.role));
    signal.throwIfAborted();
    await show(() => active.cursor.point(boundsOf(control), action));
    if (input.action !== "scroll_into_view") await show(() => active.cursor.click());
    signal.throwIfAborted();
    // Ask only after local approval and cursor work. Revalidate the target after the round trip.
    await new Promise<void>((resolve, reject) => {
      if (!pending || pending.requestId !== request.requestId)
        return reject(new Refused("Request expired."));
      pending.authorize = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      ready(request.requestId);
    });
    signal.throwIfAborted();
    requireAccessibility();
    if (
      !control.visible ||
      !control.enabled ||
      control.pid !== active.app.pid ||
      labelFor(control) !== label
    )
      throw new Refused("The control changed or became unavailable.");
    active.refs.clear();
    if (input.action === "press") await control.press();
    else if (input.action === "fill" && text !== undefined) await control.setValue(text);
    else if (input.action === "scroll_into_view") await control.scrollIntoView();
    else throw new Refused("Unsupported action.");
    return "Done. Take a new snapshot before another interaction.";
  }
  async function handle(
    request: ComputerUseRequest,
    ready: (requestId: string) => void,
  ): Promise<ComputerUseReply> {
    const { threadId, provider, session, requestId, input } = request;
    const owner = JSON.stringify([threadId, provider, session]);
    const reply = (ok: boolean, message: string): ComputerUseReply => ({
      type: "computerUseResult",
      requestId,
      ok,
      message,
    });
    if ((grant && grant.owner !== owner) || (pending && pending.owner !== owner))
      return reply(false, "Another session owns computer use.");
    if (input.action === "stop") {
      stop();
      return reply(true, "Stopped.");
    }
    if (pending) return reply(false, "Computer use is busy.");
    const abort = new AbortController();
    pending = { requestId, owner, threadId, abort };
    clearTimeout(timer);
    timer = setTimeout(stop, 55_000);
    try {
      const message = await execute(request, owner, abort.signal, ready);
      abort.signal.throwIfAborted();
      const last = {
        start: "Read controls",
        snapshot: "Read controls",
        press: "Pressed control",
        fill: "Filled field",
        scroll_into_view: "Scrolled to control",
      }[input.action];
      await grant?.bar.show(last + " · Waiting for agent");
      abort.signal.throwIfAborted();
      renew();
      return reply(true, message);
    } catch (error) {
      const stopped = abort.signal.aborted;
      stop();
      return reply(false, stopped ? "Computer use stopped." : failureMessage(error));
    } finally {
      pending = undefined;
    }
  }
  return {
    handle,
    stop,
    authorize: (id: string) => {
      if (pending?.requestId === id) pending.authorize?.();
    },
    cancel: (id: string) => {
      if (pending?.requestId === id) stop();
    },
    endTurn: (id: string) => {
      if (grant?.threadId === id || pending?.threadId === id) stop();
    },
    onStop: (listener: () => void) => {
      stopListeners.add(listener);
      return () => {
        stopListeners.delete(listener);
      };
    },
  };
}
