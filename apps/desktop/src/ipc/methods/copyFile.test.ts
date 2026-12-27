import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { copyFile } from "./copyFile.ts";

const clipboard = vi.hoisted(() => ({ uri: "" }));
vi.mock("electron", () => ({
  ClipboardItem: class {
    readonly formats: Record<string, string>;
    constructor(formats: Record<string, string>) {
      this.formats = formats;
    }
  },
  clipboard: {
    write: async ([item]: [{ formats: { "text/uri-list": string } }]) => {
      clipboard.uri = item.formats["text/uri-list"];
    },
  },
}));

it.effect("a remote file with a matching local path never copies the local file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const name = "report 1.txt";
    const target = path.join(project, name);
    yield* fs.writeFileString(target, "private");
    yield* fs.writeFileString(path.join(stateDir, "environment-id"), "host\n");
    const fetch = vi.fn(async () => new Response("remote"));
    const copy = (environmentId: string) =>
      copyFile.handler({ environmentId, name, path: target, url: "https://example.org/file" }).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          path,
          stateDir,
          platform: "linux",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ webContents: { session: { fetch } } }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Effect.provideService(HostProcess.Environment, {}),
      );
    assert.equal(yield* copy("remote"), "copied");
    const staged = yield* path.fromFileUrl(new URL(clipboard.uri));
    assert.equal(yield* fs.readFileString(staged), "remote");
    fetch.mockResolvedValueOnce(
      new Response("sign-in", { headers: { "content-type": "text/html" } }),
    );
    assert.equal(yield* copy("remote"), "web-page");
    assert.equal(yield* fs.readFileString(staged), "remote");
    assert.equal(yield* copy("host"), "copied");
    assert.equal(yield* path.fromFileUrl(new URL(clipboard.uri)), target);
    assert.isFalse(yield* fs.exists(staged));
    assert.equal(fetch.mock.calls.length, 2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
