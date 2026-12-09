import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { submitUsage } from "./submit.ts";

const run = (commands: ReadonlyArray<ReadonlyArray<string>>) =>
  submitUsage(commands).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
    Effect.provide(NodeServices.layer),
  );

describe("submitUsage", () => {
  it.effect("skips commands that aren't installed and runs the next one", () =>
    submitUsage([["p0code-missing-tokscale"], ["true"]]).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports tokscale's last line when the submit fails", () =>
    Effect.gen(function* () {
      const message = yield* run([
        ["sh", "-c", 'echo "Data to submit"; echo "Not logged in. Run tokscale login" >&2; exit 1'],
      ]);
      assert.strictEqual(message, "Tokscale submit failed: Not logged in. Run tokscale login");
    }),
  );

  it.effect("says how to install it when nothing starts", () =>
    Effect.gen(function* () {
      const message = yield* run([["p0code-missing-tokscale"]]);
      assert.match(message, /isn't installed/);
    }),
  );
});
