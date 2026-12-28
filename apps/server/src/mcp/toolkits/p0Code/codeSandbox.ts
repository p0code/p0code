import { SandboxCodeInput, SandboxCodeOptions, SandboxCodeResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { runSandboxCode, sandboxOptions } from "../../../sandboxes/codeRunner.ts";
import { method, P0ApiError } from "./api.ts";
import { localComputeCaller } from "./localCaller.ts";

export const sandboxNamespace = {
  name: "sandbox",
  doc: "Run JavaScript, Python or shell code in a local container, an organization sandbox or Boat. Local Full access threads only.",
  methods: [
    method("sandbox", {
      name: "options",
      doc: "Check the default provider and organization restrictions before sending code.",
      input: Schema.Struct({}),
      output: SandboxCodeOptions,
      run: Effect.fn("p0.sandbox.options")(function* () {
        yield* localComputeCaller("Code sandboxes");
        return sandboxOptions();
      }),
    }),
    method("sandbox", {
      name: "run",
      doc: "Run a snippet on the specified provider or the server default. Only send code to a remote provider with permission. Boat requires explicit user approval of charges and allowPaid: true.",
      access: "write",
      input: Schema.Struct({
        ...SandboxCodeInput.fields,
        provider: Schema.optionalKey(SandboxCodeInput.fields.provider),
      }),
      output: SandboxCodeResult,
      run: Effect.fn("p0.sandbox.run")(function* (input) {
        yield* localComputeCaller("Code sandboxes");
        return yield* runSandboxCode(input).pipe(
          Effect.mapError((error) => new P0ApiError({ detail: error.message })),
        );
      }),
    }),
  ],
};
