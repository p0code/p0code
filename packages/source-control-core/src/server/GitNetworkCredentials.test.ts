import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as GitNetworkCredentials from "./GitNetworkCredentials.ts";

it.effect("asks each forge in turn and keeps one resolver per forge", () =>
  Effect.gen(function* () {
    const network = yield* GitNetworkCredentials.make;
    assert.isFalse(yield* network.active);
    const answer = (host: string, value: string) => (url: URL) =>
      Effect.succeed(url.host === host ? Redacted.make(value) : undefined);
    yield* network.register("github", answer("github.com", "old"));
    yield* network.register("github", answer("github.com", "github"));
    yield* network.register("forgejo", answer("codeberg.org", "forgejo"));
    const value = (url: string) =>
      network
        .authorization(new URL(url))
        .pipe(Effect.map((header) => (header === undefined ? undefined : Redacted.value(header))));
    assert.strictEqual(yield* value("https://github.com/a/b.git"), "github");
    assert.strictEqual(yield* value("https://codeberg.org/a/b.git"), "forgejo");
    assert.isUndefined(yield* value("https://gitlab.com/a/b.git"));
  }),
);
