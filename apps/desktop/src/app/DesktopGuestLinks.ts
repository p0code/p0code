// @effect-diagnostics nodeBuiltinImport:off -- Electron partition names must be stable, short and filesystem-safe.
import * as NodeCrypto from "node:crypto";
import { GUEST_ATTACHMENT_ROUTE, GUEST_MEDIA_ROUTE } from "@t3tools/contracts";
import { readGuestAppLink } from "@t3tools/shared/remote";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { ElectronDialog } from "../electron/ElectronDialog.ts";
import { ElectronWindow } from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { DesktopEnvironment } from "./DesktopEnvironment.ts";

type GuestInvite = NonNullable<ReturnType<typeof readGuestAppLink>>;

// macOS can send open-url before app.ready. Keep invites out of the normal web link queue,
// which can open a preview in an owner thread.
const pending = new Set<string>();
let dispatch: ((invite: GuestInvite) => void) | undefined;

export function captureGuestLinks(app: Electron.App, argv: readonly string[]) {
  const receive = (value: string) => {
    const invite = readGuestAppLink(value);
    if (!invite) return false;
    if (dispatch) dispatch(invite);
    else pending.add(value);
    return true;
  };
  app.on("open-url", (event, url) => {
    if (receive(url)) event.preventDefault();
  });
  app.on("second-instance", (_, args) => args.forEach(receive));
  argv.forEach(receive);
}

export function restrictGuestWindow(
  window: Electron.BrowserWindow,
  origin: string,
  credential: string,
) {
  const contents = window.webContents;
  const session = contents.session;
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.webRequest.onBeforeRequest((details, respond) => {
    const url = parseUrl(details.url);
    respond({
      cancel:
        url?.origin !== origin ||
        (details.resourceType === "mainFrame" && url.pathname !== "/guest"),
    });
  });
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    const target = parseUrl(url);
    if (
      target?.origin === origin &&
      (target.pathname === GUEST_ATTACHMENT_ROUTE || target.pathname === GUEST_MEDIA_ROUTE)
    ) {
      contents.downloadURL(target.href);
    }
    return { action: "deny" };
  });
  // Even a failed navigation must have a credential-free URL. Only the original main frame
  // can take the invite, and a reload uses the guest cookie instead.
  let invite: string | null = credential;
  contents.ipc.on("guest:take-invite", (event) => {
    if (event.senderFrame !== contents.mainFrame || event.senderFrame.url !== `${origin}/guest`) {
      event.returnValue = null;
      return;
    }
    event.returnValue = invite;
    invite = null;
  });
  window.on("page-title-updated", (event) => event.preventDefault());
}

const openGuest = Effect.fnUntraced(function* ({ origin, credential }: GuestInvite) {
  const windows = yield* ElectronWindow;
  const dialog = yield* ElectronDialog;
  const environment = yield* DesktopEnvironment;
  const decision = yield* dialog.showMessageBox({
    type: "question",
    message: m(msg("Open this shared thread in p0code?")),
    detail: origin,
    buttons: [m(msg("Cancel")), m(msg("Open as guest"))],
    defaultId: 1,
    cancelId: 0,
  });
  if (decision.response !== 1) return;
  const window = yield* windows.create(
    {
      title: `p0code · ${origin}`,
      width: 920,
      height: 760,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        partition: `persist:guest-${NodeCrypto.createHash("sha256").update(origin).digest("hex")}`,
        preload: environment.path.join(environment.dirname, "guest-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    },
    { auxiliary: true },
  );
  restrictGuestWindow(window, origin, credential);
  yield* Effect.tryPromise({
    try: () => window.loadURL(`${origin}/guest`),
    catch: () => "guest-load-failed" as const,
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        if (!window.isDestroyed()) window.destroy();
      }),
    ),
  );
  yield* windows.reveal(window);
});

export const listen = Effect.gen(function* () {
  const dialog = yield* ElectronDialog;
  const run = Effect.runForkWith(
    yield* Effect.context<ElectronWindow | ElectronDialog | DesktopEnvironment>(),
  );
  dispatch = (invite) => {
    run(
      openGuest(invite).pipe(
        Effect.catchCause(() =>
          dialog.showErrorBox(
            "p0code",
            m(msg("Could not open the shared thread. You can still join in your browser.")),
          ),
        ),
      ),
    );
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      dispatch = undefined;
    }),
  );
  for (const link of pending) {
    const invite = readGuestAppLink(link);
    if (invite) dispatch(invite);
  }
  pending.clear();
});
