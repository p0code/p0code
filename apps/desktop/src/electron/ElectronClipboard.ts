import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { isWaylandSession } from "../snapShot/snapShot.ts";

class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()("ClipboardWriteError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not write to the clipboard.";
  }
}

class ClipboardUnfocusedError extends Schema.TaggedError<ClipboardUnfocusedError>()(
  "ClipboardUnfocusedError",
  {},
) {
  override get message(): string {
    return "p0code lost focus before the image was copied. Copy it again.";
  }
}

type ClipboardFormats = ConstructorParameters<typeof Electron.ClipboardItem>[0];

const OWN_COPY_FORMAT = 'electron application/osclipboard;format="application/x-p0code-copy"';

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

const windowBlurred = Effect.callback<void>((resume) => {
  if (!Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onBlur = () => resume(Effect.void);
  Electron.app.once("browser-window-blur", onBlur);
  return Effect.sync(() => Electron.app.removeListener("browser-window-blur", onBlur));
});

const attempt = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new ClipboardWriteError({ cause }) });

const write = (formats: ClipboardFormats) =>
  attempt(() => Electron.clipboard.write([new Electron.ClipboardItem(formats)]));

const isWayland = Effect.gen(function* () {
  return isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment);
});

// File downloads, image decoding and Wayland focus waits must all yield to a newer copy.
let latestCopy: Deferred.Deferred<"superseded"> | null = null;

export function beginClipboardCopy() {
  const previous = latestCopy;
  const token = Deferred.makeUnsafe<"superseded">();
  latestCopy = token;
  if (previous) Deferred.doneUnsafe(previous, Effect.succeed("superseded" as const));
  return {
    isCurrent: () => latestCopy === token,
    superseded: Deferred.await(token),
  };
}

type ClipboardCopy = ReturnType<typeof beginClipboardCopy>;

/**
 * Electron learns late that the focus is gone, and encoding an image takes long enough to lose it,
 * so a write that started focused can still be dropped. Chromium then answers every paste with it.
 */
const releaseDroppedWrite = Effect.fn("ElectronClipboard.releaseDroppedWrite")(function* (
  formats: ClipboardFormats,
  copy: ClipboardCopy,
) {
  if (Option.isNone(yield* windowBlurred.pipe(Effect.timeoutOption("1 second")))) return;
  yield* windowFocused;
  const hasOwnCopy = attempt(() => Electron.clipboard.has(OWN_COPY_FORMAT));
  if (!(yield* hasOwnCopy) || !copy.isCurrent()) return;
  // Only after Chromium gives up its claim does it show what the compositor holds. If that is not
  // this copy, the write was dropped and another app's copy must stay. X11 has no such second view,
  // but there another app's copy ends the claim by itself.
  if (Electron.app.commandLine.getSwitchValue("ozone-platform") === "wayland") {
    Electron.clipboard.clear();
    if (!(yield* hasOwnCopy)) return;
  }
  if (copy.isCurrent()) yield* write(formats);
});

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus, and
 * wlroots ones also drop it from XWayland. Chromium still believes it owns the clipboard, so p0code
 * then pastes the dropped copy over anything copied later in another app.
 */
const writeFocused = Effect.fn("ElectronClipboard.writeFocused")(function* (
  formats: ClipboardFormats,
  copy: ClipboardCopy,
) {
  if (!copy.isCurrent()) return;
  const ownCopy = { ...formats, [OWN_COPY_FORMAT]: "1" };
  yield* write(ownCopy);
  yield* releaseDroppedWrite(ownCopy, copy).pipe(
    Effect.catch((error) => Effect.logWarning("Could not check a clipboard write.", error)),
    Effect.forkDetach,
  );
});

/** Waits for the focus on Wayland, since a file can take minutes to download. */
export const writeClipboardFile = Effect.fn("ElectronClipboard.writeFile")(function* (
  formats: ClipboardFormats,
  copy: ClipboardCopy,
) {
  const wayland = yield* isWayland;
  if (wayland) yield* windowFocused;
  if (!copy.isCurrent()) return false;
  yield* wayland ? writeFocused(formats, copy) : write(formats);
  return true;
});

/** Fails without the focus on Wayland: a late write would replace what was copied since. */
export const writeClipboardPng = Effect.fn("ElectronClipboard.writePng")(function* (
  png: Uint8Array,
) {
  const copy = beginClipboardCopy();
  const formats = { "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }) };
  const wayland = yield* isWayland;
  if (!copy.isCurrent()) return;
  if (!wayland) return yield* write(formats);
  if (!Electron.BrowserWindow.getFocusedWindow()) return yield* new ClipboardUnfocusedError();
  yield* writeFocused(formats, copy);
});
