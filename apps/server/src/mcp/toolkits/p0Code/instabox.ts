import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PluginHost } from "../../../plugins/PluginHost.ts";
import { actions, inputs } from "../../../plugins/instabox/model.ts";
import { method, P0ApiError } from "./api.ts";
import { localComputeCaller } from "./localCaller.ts";

const action = <I extends Schema.Codec<unknown, unknown>, O extends Schema.Codec<unknown, unknown>>(
  name: keyof typeof actions,
  input: I,
  output: O,
  doc: string,
) =>
  method("instabox", {
    name,
    doc,
    access: name === "exec" || name === "create" || name === "destroy" ? "write" : "read",
    input,
    output,
    run: Effect.fn("p0.instabox")(function* (args) {
      const caller = yield* localComputeCaller("InstaBox jobs");
      const host = yield* PluginHost;
      const result = yield* host
        .invoke({
          pluginId: "instabox",
          action: name,
          input: Object.assign({}, args, { threadId: caller.id }),
        })
        .pipe(Effect.mapError((e) => new P0ApiError({ detail: e.message })));
      return yield* Schema.decodeUnknownEffect(output)(result).pipe(
        Effect.mapError(() => new P0ApiError({ detail: "Invalid InstaBox response." })),
      );
    }),
  });

const empty = Schema.Struct({});
export const instaboxNamespace = {
  name: "instabox",
  doc: "Temporary boxes on your SSH server or hosted InstaBox. One per server. Local Full access threads only.",
  methods: [
    action(
      "options",
      empty,
      actions.options.output,
      "Check available providers, default, lifetime and daily creation limit.",
    ),
    action(
      "create",
      inputs.create,
      actions.create.output,
      "Reserve a box. Hosted requires explicit user approval of charges and acceptCharges:true. Check status after errors, never retry blindly.",
    ),
    action(
      "status",
      empty,
      actions.status.output,
      "Get your thread's box ID and state. Wait for running before exec.",
    ),
    action(
      "exec",
      inputs.exec,
      actions.exec.output,
      "Run a shell script in this box for up to 20 seconds. SSH uses offline Docker with writable /tmp. Files persist between calls. No project or credentials are uploaded automatically.",
    ),
    action(
      "destroy",
      inputs.destroy,
      actions.destroy.output,
      "Delete your box and its files after saving results. Check status until absent.",
    ),
  ],
};
