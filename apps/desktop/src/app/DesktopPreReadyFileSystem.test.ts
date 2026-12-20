import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { layer } from "./DesktopPreReadyFileSystem.ts";

it.effect("distinguishes a missing pre-ready file from an existing one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    expect(yield* fs.exists(import.meta.filename)).toBe(true);
    expect(yield* fs.exists(import.meta.filename + ".missing")).toBe(false);
  }).pipe(Effect.provide(layer)),
);
