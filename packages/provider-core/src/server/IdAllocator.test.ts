import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as IdAllocator from "./IdAllocator.ts";

it.effect("gives a thread the server starts a bare UUID, which is what Copy thread ID copies", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    assert.match(
      yield* ids.allocate.thread({}),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }).pipe(Effect.provide(IdAllocator.layer)),
);
