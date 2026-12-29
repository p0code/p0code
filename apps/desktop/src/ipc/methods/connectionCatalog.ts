import * as Effect from "effect/Effect";
import { DesktopConnectionCatalogReadResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";

export const getConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([Schema.Void, Schema.Literal("wait-for-keychain")]),
  result: DesktopConnectionCatalogReadResult,
  handler: Effect.fn("desktop.ipc.connectionCatalog.get")(function* (mode) {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    if (mode === "wait-for-keychain" && store.waitForKeychain) yield* store.waitForKeychain;
    return yield* store.read;
  }),
});

export const setConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([
    Schema.String,
    Schema.Struct({ catalog: Schema.String, sshTunnelClaim: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionCatalog.set")(function* (input, event) {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    const set = (catalog: string) =>
      store.set(catalog).pipe(
        Effect.catchTags({
          DesktopConnectionCatalogEncryptionUnavailableError: () => Effect.succeed(false),
        }),
      );
    if (typeof input === "string") return yield* set(input);
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    return renderer === undefined
      ? false
      : yield* SshOnboardingClaims.save(renderer, input.sshTunnelClaim, set(input.catalog));
  }),
});
