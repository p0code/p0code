import type { AgentDesktopControlInput } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type RefObject, useLayoutEffect, useRef } from "react";

type Action = AgentDesktopControlInput["action"];
export type SendDesktopInput = (
  input: AgentDesktopControlInput,
  signal: AbortSignal,
) => Promise<boolean>;

const keyNames: Readonly<Record<string, string>> = {
  Enter: "Return",
  Backspace: "BackSpace",
  Tab: "Tab",
  " ": "space",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

function keyboardAction(event: KeyboardEvent): Action | undefined {
  const { key, ctrlKey, altKey, shiftKey, metaKey } = event;
  if (!ctrlKey && !altKey && !metaKey && Array.from(key).length === 1 && !/\p{Cc}/u.test(key)) {
    return { type: "text", text: key };
  }
  const symbol =
    keyNames[key] ??
    (/^[a-z0-9]$/i.test(key)
      ? key.toLowerCase()
      : /^F(?:[1-9]|1[0-2])$/.test(key)
        ? key
        : undefined);
  if (!symbol) return;
  const modifiers = [ctrlKey && "ctrl", altKey && "alt", shiftKey && "shift", metaKey && "super"];
  return { type: "key", key: [...modifiers.filter(Boolean), symbol].join("+") };
}

// Images use object-contain. Ignore the bars outside the rendered image.
function point(image: HTMLImageElement | null, event: MouseEvent) {
  if (!image?.naturalWidth || !image.naturalHeight) return;
  const rect = image.getBoundingClientRect();
  const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
  if (!scale) return;
  const x = (event.clientX - rect.left - rect.width / 2) / (image.naturalWidth * scale) + 0.5;
  const y = (event.clientY - rect.top - rect.height / 2) / (image.naturalHeight * scale) + 0.5;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : undefined;
}

export function DesktopInputSurface({
  image,
  screenId,
  controlId,
  send,
  release,
}: {
  image: RefObject<HTMLImageElement | null>;
  screenId: string;
  controlId: string;
  send: SendDesktopInput;
  release: (failed: boolean) => void;
}) {
  const gt = useGT();
  const surface = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own listeners and pending input only for the lifetime of this focused surface
  useLayoutEffect(() => {
    const element = surface.current!;
    const controller = new AbortController();
    const { signal } = controller;
    const stop = (failed = false) => {
      if (signal.aborted) return;
      controller.abort();
      release(failed);
    };
    // A slow link should only see the latest hover. Keep clicks and typing ordered.
    const pending: Action[] = [];
    let sending = false;
    async function drain() {
      sending = true;
      while (!signal.aborted && pending.length) {
        const action = pending.shift()!;
        const ok = await send({ screenId, controlId, action }, signal).catch(() => false);
        if (!ok) return stop(true);
      }
      sending = false;
    }
    function enqueue(action: Action) {
      if (signal.aborted) return;
      const last = pending.at(-1);
      if (last?.type === "move") pending.pop();
      if (last?.type === "scroll" && action.type === "scroll" && last.button === action.button) {
        pending[pending.length - 1] = { ...action, steps: Math.min(5, last.steps + action.steps) };
        return;
      }
      if (
        last?.type === "text" &&
        action.type === "text" &&
        last.text.length + action.text.length <= 256
      ) {
        pending[pending.length - 1] = { type: "text", text: last.text + action.text };
      } else {
        if (pending.length >= 32) return stop(true);
        pending.push(action);
      }
      if (!sending) void drain();
    }

    let down: PointerEvent | undefined;
    element.addEventListener(
      "pointerdown",
      (event) => {
        if (!event.isPrimary || !point(image.current, event)) return;
        event.preventDefault();
        element.setPointerCapture(event.pointerId);
        down = event;
      },
      { signal },
    );
    element.addEventListener(
      "pointermove",
      (event) => {
        if (down || event.buttons || !event.isPrimary) return;
        const at = point(image.current, event);
        if (at) enqueue({ type: "move", ...at });
      },
      { signal },
    );
    element.addEventListener(
      "pointercancel",
      () => {
        down = undefined;
      },
      { signal },
    );
    element.addEventListener(
      "pointerup",
      (event) => {
        if (!down || down.pointerId !== event.pointerId) return;
        const start = down;
        down = undefined;
        const from = point(image.current, start);
        const to = point(image.current, event);
        if (!from || !to) return;
        if (
          start.button === 0 &&
          Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 3
        ) {
          enqueue({ type: "drag", ...from, toX: to.x, toY: to.y });
        } else if (start.button >= 0 && start.button <= 2) {
          enqueue({
            type: "click",
            ...from,
            button: start.button === 0 ? 1 : start.button === 1 ? 2 : 3,
          });
        }
      },
      { signal },
    );
    element.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
    // Trackpads emit many small deltas. Accumulate them instead of treating
    // each pixel as a whole wheel notch.
    let wheelX = 0;
    let wheelY = 0;
    element.addEventListener(
      "wheel",
      (event) => {
        const at = point(image.current, event);
        if (!at || (!event.deltaX && !event.deltaY)) return;
        event.preventDefault();
        const unit = event.deltaMode === 0 ? 60 : 1;
        wheelX += event.deltaX / unit;
        wheelY += event.deltaY / unit;
        const vertical = Math.abs(wheelY) >= Math.abs(wheelX);
        const delta = vertical ? wheelY : wheelX;
        if (Math.abs(delta) < 1) return;
        wheelX = vertical ? 0 : delta % 1;
        wheelY = vertical ? delta % 1 : 0;
        const button = vertical ? (delta < 0 ? 4 : 5) : delta < 0 ? 6 : 7;
        enqueue({ type: "scroll", ...at, button, steps: Math.min(5, Math.floor(Math.abs(delta))) });
      },
      { signal, passive: false },
    );
    element.addEventListener(
      "keydown",
      (event) => {
        event.stopPropagation();
        if (event.isComposing) return;
        event.preventDefault();
        if (event.key === "Escape") return stop();
        const action = keyboardAction(event);
        if (action) enqueue(action);
      },
      { signal },
    );
    element.addEventListener("blur", () => stop(), { signal });
    window.addEventListener("blur", () => stop(), { signal });
    element.focus({ preventScroll: true });
    return () => controller.abort();
  }, [image, screenId, controlId, send, release]);
  return (
    <div
      ref={surface}
      role="application"
      data-keybinding-capture=""
      aria-label={gt`Press Escape to stop control`}
      tabIndex={-1}
      className="absolute inset-0 z-10 touch-none select-none ring-2 ring-primary ring-inset outline-none"
    />
  );
}
